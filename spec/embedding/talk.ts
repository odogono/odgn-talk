// The NorthTalk TS Core's embedding interface: declarations only, never compiled.
// The package is @northtalk/ts. Its Core, Group and Script are interfaces that
// the TS Core and the Zig Host Adapter (@northtalk/ts/wasm) both implement
// (ADR 0121); each Core's own extras are noted where they apply.
//
// Batch Reload is staged in TS first (embedding/batch-reload.md).
// The rest mirrors talk.go call for call. The differences are idiom only
// (ADR 0015): exceptions instead of error values, an optional
// Promise-returning `run` beside `start`/`answer`, AbortSignal instead of
// context, bigint epoch microseconds instead of time.Time, and maps built from
// Map or record() instead of pairs. None of them can be observed by a Script.
// Chapter 9 of the spec (09-embedding.md) holds the Host error catalogue and
// the Operation naming guide.
//
// Threads: TS has one, but the input-queue rules of talk.go still hold.
// Calls marked "queued" append to the Group's input queue and return at once.
// The next Pump drains the queue in call order, right after it takes its
// Clock reading. stop, cancelRun and rewindRun land at the latest at the running Pump's
// next Host crossing (an Operation or property call) or its end, and may land
// sooner, between instructions. A worker call (load, reload, extend, addLibrary,
// replaceLibrary, pump, save, inspect) made from inside the Group's own Pump,
// from an Operation function say, throws HostError "reentrant call".

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export interface Diagnostic {
  code: string;    // from the diagnostic catalogue
  message: string; // wording: not covered by parity
  unit: string;    // the Script or Library the diagnostic is in
  line: number;
  col: number;
  endLine: number; // the end of its range (chapter 2), exclusive
  endCol: number;
}

/** Rejects source: a Script, an Entry for extend Script, or a Library. */
export declare class LoadError extends Error {
  readonly diagnostics: Diagnostic[];
}

export type HostErrorCode =
  | "clock backwards" | "parent cycle" | "duplicate object id" | "name reused"
  | "reload busy" | "reentrant call" | "wrong group" | "library mismatch"
  | "reserved name" | "not adoptable" | "invalid value"
  | "invalid save" | "save mismatch" | "unknown call" | "state too large"
  | "effects pending" | "effect state unknown" | "invalid checkpoint"
  | "target retired"
  | "unknown broadcast ancestry";

/** Host misuse, refused at the call that made it (09-embedding.md). */
export declare class HostError extends Error {
  readonly code: HostErrorCode;
}

/** Load shedding, not a bug. Counts the Deliveries already queued to the Script. */
export declare class MailboxFull extends Error {}

/**
 * An ordinary, catchable Error inside the Script (ADR 0017). A catalogue
 * code the Operation doesn't declare, a code outside a declared list, or a
 * data key that clashes with a reserved key (errors.toml), or data that is
 * neither a map nor Nothing, becomes `host error` instead. The Host-side
 * detail goes only in the `call failed` report.
 */
export declare class ScriptError extends Error {
  constructor(code: string, message: string, data?: Value);
  readonly code: string;
  readonly data: Value; // a map, or nothing
  /** For `send failed`, its data's `reason`; otherwise undefined. */
  readonly reason: SendFailedReason | undefined;
}

/** Why a `send failed` came with no answer (ADR 0033). */
export type SendFailedReason =
  | "errored"
  | "limit fault"
  | "cancelled"
  | "unhandled"
  | "dropped"
  | "stopped"
  | "function gone"
  | "effect failed";

/** Thrown by call.charge; let it propagate without doing the work. */
export declare class LimitReached extends Error {}

// ---------------------------------------------------------------------------
// Values (ADR 0030)
// ---------------------------------------------------------------------------

/**
 * One immutable Script value or Host Object handle, built only through the
 * constructors below. Input the value model can't hold throws HostError
 * "invalid value". `null` and `undefined` are never accepted.
 */
export declare class Value {
  private readonly brand: "Value";
  readonly kind: Kind;
  asBool(): boolean | undefined;
  asText(): string | undefined; // always NFC
  asDecimal(): Decimal | undefined;
  asQuantity(): { number: Decimal; unit: string } | undefined;
  asCivilDate(): DateFields | undefined;
  asInstant(): bigint | undefined; // epoch microseconds
  asBytes(): Uint8Array | undefined; // a copy
  asObject(): HostObject | undefined;
  asRange(): { from: Value; to: Value } | undefined;
  asPath(): (string | number)[] | undefined; // keys as strings, 1-based positions as numbers (ADR 0184)
  readonly length: number; // list length; 0 for anything else
  index(i: number): Value; // 1-based; nothing past the end
  get(key: string): Value;
  entries(): [string, Value][]; // insertion order
  /** A Text Pattern's canonical source, for display. */
  patternSource(): string | undefined;
  /**
   * A Function Value's Home Script (ADR 0025), its only read. It is bound to
   * its Group, and doesn't survive save and restore on the Host side.
   */
  homeScript(): string | undefined;
  toString(): string; // the display form (ADR 0018)
  equals(other: Value): boolean;
}

export type Kind =
  | "nothing" | "boolean" | "number" | "quantity" | "text" | "bytes"
  | "list" | "map" | "range" | "path" | "instant" | "civil date" | "pattern" | "function" | "object";

export declare class Decimal {
  toString(): string;                  // canonical, trailing zeros kept
  toBigInt(): bigint;                  // throws unless an integer
  toNumberLossy(): number;             // nearest, ties to even; every number fits (ADR 0034)
}

export interface DateFields {
  year: number; month: number; day: number;
  hour?: number; minute?: number; second?: number; microsecond?: number;
}

export declare const nothing: Value;
export declare function bool(b: boolean): Value;
export declare function text(s: string): Value;    // a lone surrogate throws; NFC applied, uncharged
export declare function num(n: number | bigint): Value; // shortest round-trip; NaN, ±Infinity, >34 digits, |n| >= 1e34 throw
export declare function dec(s: string): Value;     // the `as number` grammar
export declare function quantity(n: Decimal, unit: string): Value;
export declare function civilDate(f: DateFields | string): Value; // fields, or the `as civil date` grammar
export declare function instant(epochMicros: bigint): Value;       // JS Date is never accepted
/** Date.now() as epoch microseconds, for a manual Pump. It does not clamp. */
export declare function nowMicros(): bigint;
export declare function bytes(b: Uint8Array): Value;              // copied in
export declare function list(...vs: Value[]): Value;
/** Two numbers, or two Quantities of one dimension, kept as given (ADR 0034). */
export declare function range(from: Value, to: Value): Value;
/** Keys as strings, positions as non-zero integers of magnitude at most 2^31 - 1 (ADR 0184). Anything else throws. */
export declare function path(steps: readonly (string | number)[]): Value;
/** Insertion order. A duplicate key after NFC throws. */
export declare function map(m: Map<string, Value> | Iterable<[string, Value]>): Value;
/** Literal records in Host code. Throws on integer-like keys, which JS reorders. */
export declare function record(o: Record<string, Value>): Value;

/**
 * Zone Rules for the IANA zone `zone` from `from` up to `until`, exclusive,
 * as an ordinary map Value (chapter 7, Zone Rules; ADR 0179): the offset in
 * effect at `from`, then each Instant in the window where it changes, from
 * the runtime's own zone data. Uncharged, outside any Run. An unknown zone,
 * an empty window, or an offset that isn't whole minutes throws invalid value.
 */
export declare function zoneRules(zone: string, from: Date, until: Date): Value;
/**
 * Plain JS data to a Value by the named constructors (ADR 0119). A Value
 * passes through; null and undefined are nothing; arrays are lists, holes
 * nothing; plain objects follow record(); a Map follows map(). A JS number
 * throws by default; numbers "integer" applies num() to safe integers only,
 * while "decimal" applies num() to any number. Other numbers in "integer"
 * mode throw invalid value naming dec() and { numbers: 'decimal' }.
 * Anything else, including Date, class instances and cyclic data, throws
 * invalid value.
 */
export declare function toValue(plain: unknown, options?: { numbers?: "refuse" | "integer" | "decimal" }): Value;
export type PlainValue =
  | null | boolean | string | Decimal | Uint8Array | Value
  | PlainValue[] | { [key: string]: PlainValue } | Map<string, PlainValue>;
/**
 * A Value as plain JS data (ADR 0119): nothing is null; numbers are a Decimal,
 * or canonical text with numbers "string"; lists are arrays; maps are plain
 * objects, or a Map in insertion order with maps "map". Every other kind
 * comes back as the Value itself.
 */
export declare function fromValue(
  v: Value,
  options?: { numbers?: "decimal" | "string"; maps?: "object" | "map" },
): PlainValue;

// ---------------------------------------------------------------------------
// JSON and the Value Encoding (ADRs 0021, 0030)
// ---------------------------------------------------------------------------

export declare function decodeJson(s: string): Value; // numbers read from text, never JSON.parse
export declare function encodeJson(v: Value): string;
/** The `+` rules, outside any Run and uncharged. Throws the ScriptError `+` would raise. */
export declare function add(a: Value, b: Value): Value;
export declare function encodeValue(v: Value): string; // a Function Value throws
/** Accepts only the forms encodeValue writes; otherwise throws invalid value.
 * JSON white space and string escapes are syntax, and text is normalised to NFC
 * as described in chapter 9's canonical decoding rule. */
export declare function decodeValue(
  s: string,
  resolve: (kind: string, id: string) => HostObject | undefined,
): Value;

// ---------------------------------------------------------------------------
// Shapes (ADRs 0015, 0030)
// ---------------------------------------------------------------------------

/**
 * T is the JS form a typed Host function receives for this Shape (#1420);
 * it is compile-time only.
 */
export declare class Shape<T = unknown> { private readonly brand: "Shape"; private readonly plain?: T }
export type FieldShape = Shape | { shape: Shape; optional: true };

export declare const shape: {
  any: Shape<Value>; nothing: Shape<null>; bool: Shape<boolean>; number: Shape<Decimal>; text: Shape<string>;
  value: Shape<Value>; // every value, including nested Function Values; not a storage encoding
  bytes: Shape<Uint8Array>; instant: Shape<bigint>; civilDate: Shape<Value>; range: Shape<Value>; path: Shape<Value>; pattern: Shape<Value>;
  function: Shape<Value>; // a Function Value; any data Shape refuses one with `not encodable`
  literal(v: string): Shape<string>;
  literal(v: boolean): Shape<boolean>;
  literal(v: Decimal): Shape<Decimal>;
  literal(v: Value): Shape<Value>;
  quantityOf(unit: string): Shape<Value>;
  quantityKind(kind: string): Shape<Value>;
  listOf(s: Shape): Shape<Value>;
  map(fields: Record<string, FieldShape>): Shape<Value>; // closed
  openMap(fields: Record<string, FieldShape>): Shape<Value>;
  object<N>(kind: ObjectKind<N>): Shape<HostObject<N>>;
  oneOf(...ss: Shape[]): Shape<Value>;
  /** Supplied Nothing arrives as null; an omitted trailing argument as undefined. */
  optional<T>(s: Shape<T>): Shape<T | null | undefined>; // Nothing or s; an outer Optional suffix may be omitted
};

/** True exactly when v fits s, with a Capability argument's acceptance; pure and uncharged (ADR 0176). */
export declare function conforms(v: Value, s: Shape): boolean;
/** The `explain` Built-in's report for v against s: a list of mismatch maps, empty when v fits (ADR 0176). */
export declare function explain(v: Value, s: Shape): Value;

// ---------------------------------------------------------------------------
// Capabilities and Operations (ADRs 0012, 0015)
// ---------------------------------------------------------------------------

export interface Cost { fuel: number; alloc?: number }
/** When an Operation lists any, the Core enforces the list (ADRs 0017, 0033). */
export interface ErrorDecl { code: string; fields?: Record<string, FieldShape> }

interface OpBase<A extends readonly Shape[], R> {
  /** A trailing Optional suffix may be omitted; Host functions receive only supplied args. */
  args?: A;
  /**
   * Argument Labels, one per argument after the first, that a call may write
   * between its arguments; checked at load only (ADR 0115). Empty is absent.
   */
  labels?: string[];
  result?: R;
  cost: Cost;
  errors?: ErrorDecl[];
  /** Also callable as a Host Command by its name alone; refused on a Reserved Word. */
  command?: boolean;
  /** Plain text for tooling only: the Host Manifest carries these, and nothing else reads them. */
  description?: string;
  examples?: string[]; // NorthTalk source, each calling this Operation
}
export type ScopeDecl =
  | { opens: string; abandon: string; closes?: never }
  | { closes: string; opens?: never; abandon?: never };

/** The Grant release contract; see chapter 9, The Grant release hook. */
export type ReleaseReason = "stop" | "reload" | "revoke" | "disable";
export interface GrantContext<B> {
  readonly group: Group;
  readonly scriptName: string;
  readonly grantName: string;
  readonly binding: B;
  readonly now: bigint;
  readonly reason: ReleaseReason;
}
/** Synchronous and unmetered; exceptions cannot refuse release. */
export type ReleaseHook<B> = (context: GrantContext<B>) => void;

/** Synchronous, unmetered Host lifecycle work; see embedding/scoped-effects.md. */
export interface SegmentContext<B> {
  readonly group: Group; // identity namespace, not just its name
  readonly scriptName: string;
  readonly runId: string;
  readonly grantName: string; // the first enrolled Grant
  readonly segmentId: string;
  readonly binding: B;
  readonly now: bigint;
  readonly grants: readonly SegmentGrant<B>[]; // enrolled, in enrollment order; begin sees only the first
}
export interface SegmentGrant<B> {
  readonly grantName: string;
  readonly binding: B;
}
export interface EffectResult {
  status: "ok" | "failed" | "unknown";
  detail?: string; // Host-only, not covered by parity
}
export interface SegmentLifecycle<B> {
  begin(context: SegmentContext<B>): EffectResult;
  commit(context: SegmentContext<B>): EffectResult;
  rollback(context: SegmentContext<B>): EffectResult;
}
/** Compared by identity: Grants mapped to one coordinator share a Segment's participant. */
export type SegmentCoordinator = SegmentLifecycle<unknown>;
/** Maps each binding to its coordinator once, when a Grant is created. */
export interface CoordinatedLifecycle<B> {
  coordinator(binding: B): SegmentCoordinator;
}

/**
 * A Host function's arguments and result in the JS forms of their Shapes
 * (ADR 0120): a checked argument arrives as the Shape's T, and the Core
 * converts a returned T back by the named constructors. A number result may
 * also be a bigint, and any result may be a Value. A Shape whose T was lost
 * (a `Shape[]` built at run time) types its argument unknown.
 */
export type PlainArg<S> = S extends Shape<infer T> ? (unknown extends T ? unknown : T) : unknown;
export type PlainResult<R> = [R] extends [undefined]
  ? Value
  : (R extends Shape<infer T> ? (unknown extends T ? unknown : T extends Decimal ? Decimal | bigint : T) : unknown) | Value;
type PlainArgs<A extends readonly Shape[]> = { -readonly [K in keyof A]: PlainArg<A[K]> };

export interface ImmediateOp<B, A extends readonly Shape[] = Shape[], R = Shape> extends OpBase<A, R> {
  mode: "immediate";
  ask?: "for"; // the Ask Word: `ask g for op`; absent is `to` (ADR 0185)
  scope?: ScopeDecl;
  segmentBound?: boolean; // absent/false: ordinary immediate effects
  metering?: "read-only" | "segment-bound"; // absent: up-front charging only
  /** Return a result, or throw ScriptError, LimitReached, or anything else as `host error`. */
  do(call: Call<B, PlainResult<R>>, ...args: PlainArgs<A>): PlainResult<R>;
}
/**
 * Exactly one of `start` and `run`. `run` is Promise sugar: the Core answers
 * or fails when it settles. After a restore a `run` call can be answered,
 * failed or reissued, but adopting one throws "not adoptable".
 */
export interface SuspendingOp<B, A extends readonly Shape[] = Shape[], R = Shape> extends OpBase<A, R> {
  mode: "suspending";
  ask?: "for"; // the Ask Word: `ask g for op`; absent is `to` (ADR 0185)
  maxPendingMs?: number; // whole milliseconds; otherwise the Script's maxWaitMs
  metering?: "read-only"; // permits call.requestCharge
  start?(call: Call<B, PlainResult<R>>, ...args: PlainArgs<A>): void;
  run?(call: Call<B, PlainResult<R>>, ...args: PlainArgs<A>): Promise<PlainResult<R>>;
}
export interface FireOp<B, A extends readonly Shape[] = Shape[], R = Shape> extends OpBase<A, R> {
  mode: "fire-and-forget";
  segmentBound?: boolean; // absent/false: final at the call (ADR 0205)
  fire(call: Call<B, PlainResult<R>>, ...args: PlainArgs<A>): void;
}
export type Operation<B, A extends readonly Shape[] = Shape[], R = Shape> =
  | ImmediateOp<B, A, R> | SuspendingOp<B, A, R> | FireOp<B, A, R>;

/** What `defineCapability` infers each Operation's types from. */
interface OpDecl { mode: Operation<unknown>["mode"]; args?: readonly Shape[]; result?: Shape }
type ArgsOf<D> = D extends { args?: infer A extends readonly Shape[] } ? A : [];
type ResultOf<D> = D extends { result?: infer R } ? R : undefined;
type ByMode<B, D> = D extends { mode: "immediate" } ? ImmediateOp<B, ArgsOf<D>, ResultOf<D>>
  : D extends { mode: "suspending" } ? SuspendingOp<B, ArgsOf<D>, ResultOf<D>>
  : FireOp<B, ArgsOf<D>, ResultOf<D>>;
/** Each Operation typed from its own literal `args` and `result`. */
export type Operations<B, O> = { [K in keyof O]: Pick<O[K], keyof OpDecl & keyof O[K]> & ByMode<B, O[K]> };
/** A Capability definer for binding type B; see Core.defineCapability. */
export type CapabilityDefiner<B> = <const O extends Record<string, OpDecl>>(
  name: string,
  ops: Operations<B, O>,
  lifecycle?: SegmentLifecycle<B> | CoordinatedLifecycle<B>,
  release?: ReleaseHook<B>,
) => CapabilityDef<B>;

/** Declarations are ordered by name, whatever order the record is in. */
export interface CapabilityDef<B> {
  readonly name: string;
  /** A reusable template. Each load binds it to one Script. */
  grant(ops: string[] | "all", binding: B): Grant<B>;
}
export interface Grant<B> { readonly binding: B; readonly capability: CapabilityDef<B> }

export interface Call<B, R = Value> {
  readonly group: Group; // worker calls remain forbidden in callbacks
  readonly id: string;         // unique within the Group ("pricing/r1.c1")
  readonly scriptName: string;
  readonly runId: string;
  readonly grantName: string;
  readonly segmentId: string;
  readonly scopeName?: string;
  readonly automatic: boolean; // true only for Core-triggered abandonment
  readonly delivery?: string;  // the Host Delivery that started the Run; absent when none did
  readonly binding: B;
  readonly now: bigint;        // the last observed Clock reading
  readonly signal: AbortSignal; // aborted when the call is abandoned, including by a timeout
  /** Legal only while starting a Script call; forbidden for automatic abandonment. Throws LimitReached. */
  charge(fuel: number): void;
  /**
   * Queued, into the Group that made this Call, never one restored from it.
   * Ignored once the call isn't pending: abandoned, its Run ended, or discarded by a restore.
   */
  answer(v: R, lateCost?: { fuel: number }): void; // a suspending Operation's result form
  fail(e: ScriptError): void;
  /**
   * Queues a charge request for a suspending Operation declared metering "read-only".
   * Throws HostError `invalid value`, allocating no id, for an invalid amount, an
   * ineligible call or a second unresolved request.
   */
  requestCharge(fuel: number): ChargeRequest;
}
export interface ChargeRequest {
  readonly id: string; // Group-wide "q1", "q2", … in enqueue order
  readonly result: Promise<ChargeResult>; // settles at the processing Pump's end
}
export interface ChargeResult {
  readonly kind: "charge result";
  readonly request: string;
  readonly call: string;
  readonly fuel: number; // requested amount; only accepted contributes Fuel
  readonly status: "accepted" | "limit" | "inactive";
}

// ---------------------------------------------------------------------------
// Standard Capabilities (ADRs 0023, 0024; #71)
// ---------------------------------------------------------------------------

/**
 * Per-call costs, keyed by Operation name and copied by the factory.
 * Missing or invalid costs throw HostError `invalid value` (chapter 9).
 * Extra names are ignored; an absent alloc is zero.
 */
export type Costs = Readonly<Record<string, Cost>>;

/**
 * The binding is the default zone; an omitted or Nothing zone is undefined.
 * toInstant receives a resolved disambiguation, defaulting to "compatible".
 * Throw ScriptError `unknown zone` {zone} for an unknown zone, and
 * `ambiguous time` {civil, zone} from toInstant with "reject" (ADR 0033).
 */
export interface CalendarImpl {
  today(call: Call<string>, zone?: string): Value;
  now(call: Call<string>, zone?: string): Value;
  toCivil(call: Call<string>, instant: Value, zone?: string): Value;
  toInstant(call: Call<string>, civil: Value, disambiguation: string, zone?: string): Value;
  offset(call: Call<string>, instant: Value, zone?: string): Value;
  zone(call: Call<string>, zone?: string): Value;
}
/**
 * The binding is the default tag. The Core checks the effective tag's RFC 5646
 * syntax before these run; the Host owns supported-tag lookup and fallback.
 * Omitted/Nothing tags arrive as undefined; opts has all keys with defaults
 * filled in. Every Host failure becomes host error, including bad locale.
 */
export interface LocaleImpl {
  compare(call: Call<string>, a: Value, b: Value, opts: Value, tag?: string): Value;
  rank(call: Call<string>, texts: Value, opts: Value, tag?: string): Value;
  upper(call: Call<string>, s: Value, tag?: string): Value;
  lower(call: Call<string>, s: Value, tag?: string): Value;
  numberSymbols(call: Call<string>, tag?: string): Value;
  monthNames(call: Call<string>, opts: Value, tag?: string): Value;
  dayNames(call: Call<string>, opts: Value, tag?: string): Value;
  tag(call: Call<string>, tag?: string): Value;
}
/**
 * A musical clock (ADR 0166): wait receives the Quantity a Script waits for,
 * a whole number of bars or beats, 1 or more. Answer the call with Nothing
 * when that many lines have passed on the Host's Transport, or fail it.
 */
export interface MusicalClockImpl {
  wait(call: Call<unknown>, count: Value): void;
}
export interface TimerImpl {
  schedule(call: Call<unknown>, name: string, at: Value, message: string, args: Value): void;
  cancel(call: Call<unknown>, name: string): void;
}
/**
 * The binding is the Store's name. The Core has checked the Shapes and
 * refused an empty key with `invalid key`; default and by arrive as supplied.
 * set, delete, increment and swap are Segment-bound: they act on the calling
 * Segment's pending writes, which commit applies and rollback discards.
 * Throw ScriptError `can't store` {kind}, `store full` {limit} or `store busy`
 * {key}, and from increment the error `add` throws (chapter 7, ADR 0062).
 * The implementation is its own Segment Coordinator, which a SqliteImpl gives
 * for the database that keeps its Stores (ADR 0070).
 */
export interface StoreImpl extends SegmentLifecycle<string> {
  /** Final at the call; message is effective, defaulting to storeChanged.
   * Throw ScriptError `watch limit` {limit} before changing any registration. */
  watch(call: Call<string>, name: string, prefix: string, message: string): void;
  unwatch(call: Call<string>, name: string): void;
  release(context: GrantContext<string>): void;
  get(call: Call<string>, key: string, fallback?: Value): Value;
  set(call: Call<string>, key: string, value: Value): void;
  delete(call: Call<string>, key: string): void;
  keys(call: Call<string>, prefix?: string): Value;
  increment(call: Call<string>, key: string, by?: Value): Value;
  swap(call: Call<string>, key: string, expected: Value, replacement: Value): boolean;
}
/**
 * sqlite is optional (chapter 7, ADR 0070). The binding names a database the
 * Host keeps; tables, when present, limits the tables a Grant may use, and
 * maxRows caps the rows a call may give.
 */
export interface SqliteBinding {
  readonly database: string;
  readonly tables?: readonly string[];
  readonly maxRows: number;
}
/** NULL, INTEGER, REAL, TEXT and BLOB. */
export type SqlValue = null | bigint | number | string | Uint8Array;
/** A list binds `?` and `?NNN`; a Map binds `:name`, keyed without the colon. */
export type SqlParams = readonly SqlValue[] | ReadonlyMap<string, SqlValue>;
export interface SqlRows {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly SqlValue[])[]; // each in column order
}
/**
 * The Core has checked the Shapes and max and converted params by the chapter 7
 * rules. query and change call beforeStep exactly once immediately before every
 * SQLite step, including the completion check and the probe past max, and let
 * its LimitReached propagate without stepping. The Core converts the result, raising `sql` for a
 * column named twice and `unrepresentable` for a double it can't hold.
 * change, begin, commit and rollback are Segment-bound: they act inside the
 * calling Segment's transaction, which the coordinator publishes or discards.
 * begin, commit and rollback open, release and roll back a savepoint. A failed
 * call leaves the database as it was. Throw ScriptError `sql` {reason},
 * `constraint` {kind}, `sqlite busy`, `not read-only`, `too many rows` {max},
 * or `unrepresentable` {column} for TEXT that isn't valid UTF-8 (chapter 9).
 */
export interface SqliteImpl {
  /** Called once per Grant. The same database gives the same coordinator. */
  coordinator(database: string): SegmentCoordinator;
  query(call: Call<SqliteBinding>, sql: string, params: SqlParams, max: number, beforeStep: () => void): SqlRows;
  change(call: Call<SqliteBinding>, sql: string, params: SqlParams, max: number, beforeStep: () => void): SqlRows & { readonly changes: number };
  begin(call: Call<SqliteBinding>): void;
  commit(call: Call<SqliteBinding>): void;
  rollback(call: Call<SqliteBinding>): void;
}
/**
 * user is optional (chapter 7, ADR 0077), and has no binding. The Core has
 * checked the Shapes and refused an empty items with `out of domain`; an
 * omitted prompt, default or title is "". confirm, choose and enter start a
 * suspending call with maxPendingMs 2147483647. confirm answers a boolean,
 * false for a dismissal; choose one of items, or with multiple a list of them
 * in list order; enter text. choose and enter answer Nothing for a cancel.
 * Throw ScriptError `user busy` while the Script has another prompt
 * unanswered. notify is fire-and-forget.
 */
export interface UserImpl {
  confirm(call: Call<unknown>, message: string): void;
  choose(call: Call<unknown>, items: readonly string[], prompt: string, multiple: boolean): void;
  enter(call: Call<unknown>, message: string, fallback: string): void;
  notify(call: Call<unknown>, message: string, title: string): void;
}
/**
 * http is optional (chapter 7, ADR 0124). The binding is the Host's own
 * description of the addresses a Grant may listen on; the Core never reads
 * it. The Core has checked the Shapes and raised `invalid serve` and
 * `invalid response`. serve hears its effective message, `httpRequest` for an
 * omitted or Nothing one, and an omitted options as an empty map; it starts a
 * suspending call with maxPendingMs 2147483647, answered with {host, port}
 * once the Host listens, or failed with `address in use` or `bad address`.
 * respond hears the response as the Script gave it, except that `json` is its
 * compact JSON text; fail it with `already responded`, `exchange closed` or
 * `not owner` when the Call's delivery isn't the exchange's.
 */
export interface HttpImpl {
  serve(call: Call<unknown>, name: string, prefix: string, message: string, options: Value): void;
  unserve(call: Call<unknown>, name: string): void;
  respond(call: Call<unknown>, exchange: HostObject, response: Value): void;
}
/**
 * peer is optional (chapter 7, ADR 0153). The binding is the Host's own
 * description of the names a Grant may reach and expose; the Core never reads
 * it. The Core has checked the Shapes and raised `out of domain`, `wrong
 * kind`, `bad message name` and `not encodable`. Expose and reach start
 * suspending calls: answer reach with a Host Object of kind `peer` made in
 * the calling Group, or fail it with `bad address` or `not exposed`; answer
 * expose with the exposure's Peer, or fail it with `bad address` or `name in
 * use`. Post and call hear the Peer, the Selector and the arguments, through
 * the sending Script's Grant; answer call with the receiver's reply, or fail
 * it with `send failed` and `{reason, error}`. A Remote Send is delivered at
 * most once.
 */
export interface PeerImpl {
  /** No name makes a new unnamed exposure. Answers with the exposure's Peer. */
  expose(call: Call<unknown>, name?: string): void;
  /** A name withdraws a named exposure; a Peer, the exposure it stands for. */
  unexpose(call: Call<unknown>, exposure: string | HostObject): void;
  reach(call: Call<unknown>, address: string): void;
  post(call: Call<unknown>, peer: HostObject, message: string, args: Value[]): void;
  call(call: Call<unknown>, peer: HostObject, message: string, args: Value[]): void;
  /** The Caller Identity recorded for call.delivery, or Nothing (ADR 0154). */
  caller(call: Call<unknown>): Value;
}
/** Write shows the Value's text form. Read answers with text, without its line break. */
export interface ConsoleImpl {
  write(call: Call<unknown>, value: Value): void;
  read(call: Call<unknown>): void;
}

// ---------------------------------------------------------------------------
// Host Objects (ADRs 0012, 0016)
// ---------------------------------------------------------------------------

export interface PropDef<N> {
  shape?: Shape;
  get(o: HostObject<N>): Value;
  /** Omit for read-only. Throw ScriptError to refuse. */
  set?(o: HostObject<N>, v: Value): void;
  getCost?: Cost;
  setCost?: Cost;
}
/**
 * An Object Kind's ordered, named collection of Host Objects (#1143). `shape`
 * is an Object Shape or a `OneOf` of them; results are checked against it,
 * wrapped in Optional. `at` gets a nonzero index: positive from the front,
 * negative from the end. Callbacks are synchronous and read-only.
 */
export interface ObjectElements<N> {
  shape: Shape;
  count(o: HostObject<N>): Value;
  at(o: HostObject<N>, index: number): Value;
  find(o: HostObject<N>, name: string): Value;
  countCost: Cost;
  atCost: Cost;
  findCost: Cost;
}
export interface ObjectKindDef<N> {
  name: string;
  props: Record<string, PropDef<N>>;
  /** For the Host Manifest only. setParent doesn't check it. */
  parentKinds?: string[];
  /** Omit for a kind with no collection. */
  elements?: ObjectElements<N>;
}
export interface ObjectKind<N = unknown> { readonly name: string }

/** A Group-scoped handle to something the Host owns. */
export interface HostObject<N = unknown> {
  readonly id: string;
  readonly kind: ObjectKind<N>;
  readonly native: N;
  readonly value: Value;
}

// ---------------------------------------------------------------------------
// Limits (ADRs 0006, 0015, 0026; #71)
// ---------------------------------------------------------------------------

export interface Limits {
  fuelPerRun: number;
  allocPerRun: number;
  persistentState: number; // Script-wide; never overridden per Delivery
  callDepth: number;
  patternSize: number; // Text Pattern program instructions; never overridden per Delivery
  mailboxDepth: number;
  maxWaitMs: number; // whole milliseconds; a fraction throws "invalid value"
  maxJoin: number;
  cleanupBudget: number;
}
export declare const defaultLimits: Readonly<Limits>;

/** Tightens per-Run limits for one Delivery. Loosening throws "invalid value". */
export type LimitOverride = Partial<Pick<Limits, "fuelPerRun" | "allocPerRun" | "maxWaitMs" | "maxJoin">>;

// ---------------------------------------------------------------------------
// Core
// ---------------------------------------------------------------------------

export interface Versions {
  language: string;
  costModel: string;
  unicode: string;
  core: string; // "ts/0.1.0": informational
  saveFormat: string;
}
export declare const coreVersions: Versions;

export interface GroupOptions {
  name: string;
  /** Called when a queued Host Input makes the Group runnable. Don't pump inside it. */
  onReady?(): void;
  trace?: (line: string) => void;
  /** Seeds the generator `random` draws from, 0 to 2^64 - 1; 0 when absent. */
  seed?: bigint;
  /** From musicalClockCapability. Every Script holds it as the reserved Grant `musical-clock`. */
  musicalClock?: CapabilityDef<unknown>;
}

/** Compile-time Operation modes, argument Shapes and labels, by the Grant name in source. */
export type GrantDecls = Readonly<Record<string, Readonly<Record<string, {
  mode: "immediate" | "suspending" | "fire-and-forget";
  ask?: "for";
  args: readonly Shape[];
  labels?: readonly string[];
  command?: boolean;
}>>>>;

export interface LibrarySource { name: string; version: string; source: string }
export interface OperationRef { capability: string; operation: string }

export interface Library {
  readonly name: string;
  readonly version: string;
  readonly source: string;
  readonly identity: Uint8Array; // 32 bytes
  readonly imports: readonly Library[];
  readonly needs: readonly OperationRef[];
}

/** Process-wide: the compile cache, and Capability and Object Kind definitions. */
export interface Core {
  readonly versions: Versions;
  /**
   * A plain lifecycle makes each Grant its own coordinator. Host functions
   * take and return their Shapes' JS forms (ADR 0120). A Capability with a
   * binding names its type by currying: `defineCapability<Db>()(name, ops)`.
   */
  defineCapability<const O extends Record<string, OpDecl>>(name: string, ops: Operations<void, O>, lifecycle?: SegmentLifecycle<void> | CoordinatedLifecycle<void>, release?: ReleaseHook<void>): CapabilityDef<void>;
  defineCapability<B>(): CapabilityDefiner<B>;
  defineObjectKind<N>(k: ObjectKindDef<N>): ObjectKind<N>;
  clockCapability(costs: Costs): CapabilityDef<void>;
  calendarCapability(impl: CalendarImpl, costs: Costs): CapabilityDef<string>; // binding: default zone
  localeCapability(impl: LocaleImpl, costs: Costs): CapabilityDef<string>;     // binding: default tag
  /** With a lifecycle or coordinator, schedule and cancel are Segment-bound (ADR 0205). */
  timerCapability(impl: TimerImpl, costs: Costs, segment?: SegmentLifecycle<unknown> | CoordinatedLifecycle<unknown>): CapabilityDef<unknown>;
  consoleCapability(impl: ConsoleImpl, costs: Costs): CapabilityDef<unknown>;
  storeCapability(impl: StoreImpl, costs: Costs): CapabilityDef<string>;      // binding: the Store's name; impl coordinates every binding
  /** Optional for Hosts. perStep is whole Fuel charged before each SQLite step; a bad one throws "invalid value". */
  sqliteCapability(impl: SqliteImpl, costs: Costs, perStep: number): CapabilityDef<SqliteBinding>;
  /** Optional for Hosts. */
  userCapability(impl: UserImpl, costs: Costs): CapabilityDef<unknown>;
  /** Optional for Hosts. */
  httpCapability(impl: HttpImpl, costs: Costs): CapabilityDef<unknown>;
  /** Optional for Hosts. At most one peer Grant per Script; Load refuses a second as "invalid value". */
  peerCapability(impl: PeerImpl, costs: Costs): CapabilityDef<unknown>;
  /** The Core-fixed Object Kind `peer`, with no properties; the Host makes each Peer with it. */
  readonly peerKind: ObjectKind<unknown>;
  /** For the Group option musicalClock: one suspending `wait`, with no maxPending (ADR 0166). */
  musicalClockCapability(impl: MusicalClockImpl, costs: Costs, release?: ReleaseHook<unknown>): CapabilityDef<unknown>;
  /** Throws LoadError. `imports` holds every Library its `use` lines name. */
  compileLibrary(src: LibrarySource, imports?: Library[], declarations?: GrantDecls): Library;
  newGroup(o: GroupOptions): Group;
  restore(save: Uint8Array, o: RestoreOptions): { group: Group; result: RestoreResult };
  /**
   * A save's State Fingerprint, 32 bytes, without restoring it (chapter 10).
   * Throws "invalid save" for unreadable bytes, "save mismatch" for another Core family or save-format version.
   */
  stateFingerprint(save: Uint8Array): Uint8Array;
}
/** The TS Core's is synchronous; @northtalk/ts/wasm's returns a Promise, as it compiles the module. */
export declare function createCore(): Core;
/**
 * Dedents NorthTalk source written as a template literal. Reads the raw
 * template: only \` and \$ lose their backslash. Strips the longest exactly
 * matching whitespace prefix of the non-blank lines, after dropping a blank
 * first and last line; tabs are never expanded. Any JS interpolation throws.
 */
export declare function talk(strings: TemplateStringsArray, ...values: never[]): string;

// ---------------------------------------------------------------------------
// Group
// ---------------------------------------------------------------------------

export interface LoadOptions {
  name: string;
  source: string;
  /** Keyed by the name the Script uses. */
  grants: Record<string, Grant<any>>;
  /** Trim once at Load, including Library needs and implicit abandonment dependencies. */
  grantsAsUsed?: boolean;
  /** Refuse any possible Suspension Point as `can't suspend here`; kept by Reload, Extend, Library replacement and restore. */
  forbidSuspension?: boolean;
  owner?: HostObject;
  objects?: Record<string, HostObject>;
  limits?: Partial<Limits>;
}

export interface Message {
  name: string;
  args?: Value[];
  limits?: LimitOverride;
}

/** Settles when a Pump ends the Run it started. Rejects with ScriptError `send failed`. */
export interface Requested { id: string; result: Promise<Value> }
/** Worker outcome. Pump refusal retains the Request and leaves it queued. */
export type PumpedRequest =
  | { admitted: false; error: unknown }
  | { admitted: true; requested: Requested; pump:
      | { ok: true; result: PumpResult }
      | { ok: false; error: unknown } };

/** Settles, never rejects, when a Pump seals the Verdict: often before the Run ends. */
export interface Deciding { id: string; decided: Promise<Decided> }
export type Verdict = "allowed" | "vetoed" | "undecided";
export interface Decided {
  delivery?: string;
  broadcast?: string;
  verdict: Verdict;
  vetoes: { script: string; run: string; reason: Value }[]; // recipient order
  undecided: { script: string; run?: string; outcome: Outcome }[];
}

export interface PumpOptions {
  fuelSlice?: number; // per Script, per Pump
  fuelCap?: number;   // across the Group
}
export interface CancelCausalWorkResult { reports: Report[]; nextDeadline?: bigint }
export interface PumpResult {
  state: "idle" | "sliced" | "stopped" | "rewound"; // rewound: a Rewind landed, and the Pump returned at once
  nextDeadline?: bigint;
  fuelUsed: number;
  reports: Report[];
}

export type CarryOver = "reset variables" | "carry variables";

export interface Group {
  readonly name: string;
  script(name: string): Script | undefined;
  /** Any time, inside a Pump too. Its Scripts' names in load order; not a Host Input, and not traced. */
  scriptNames(): string[];
  /** Any time, inside a Pump too. The user Libraries it holds now, in the order it added them, as RestoreOptions.libraries takes them; includes those ReplaceLibrary recompiled. Not a Host Input, and not traced. */
  libraries(): Library[];
  /** Worker. Throws LoadError or HostError. */
  load(o: LoadOptions): Script;
  /** Worker, Host Input. */
  addLibrary(l: Library): void;
  /** Worker, one atomic Host Input. Recompiles dependents and stop-and-reloads importers; keepMailbox keeps each one's mailbox, as Reload's does. */
  replaceLibrary(l: Library, carry: CarryOver, o?: { keepMailbox?: boolean }): Report[];
  /**
   * Any time, inside a Pump too. Throws HostError "duplicate object id". A
   * parent takes effect at once; it is "wrong group" if not this Group's and
   * "invalid value" if disposed (ADR 0152).
   */
  object<N>(
    kind: ObjectKind<N>,
    id: string,
    native: N,
    o?: { parent?: HostObject },
  ): HostObject<N>;
  /** Any time, inside a Pump too. The handle with this Object Kind name and id, disposed or not, such as one Restore made. */
  objectById(kind: string, id: string): HostObject | undefined;
  /** Queued. Refuses cycles and disposed children at the call when known; otherwise Pump reports a host error. */
  setParent(o: HostObject, parent: HostObject | undefined): void;
  dispose(o: HostObject): void;
  holdTarget(o: HostObject): void;
  releaseTarget(o: HostObject): void;
  cancelTarget(o: HostObject): void;
  /** Queued. Cancels the Target's work and disposes it permanently (embedding/target-retirement.md). */
  retireTarget(o: HostObject): void;
  /** Worker. Ends selected Causal Work between Pumps. */
  cancelCausalWork(ids: readonly string[]): CancelCausalWorkResult;
  /** Queued. Returns the delivery id. Throws MailboxFull or HostError. */
  deliver(to: HostObject, m: Message): string;
  /**
   * Queued. Aborting signal queues cancel-delivery: it cancels the Run, or
   * removes a Delivery still in the mailbox with a "cancelled" run end.
   */
  request(to: HostObject, m: Message, o?: { signal?: AbortSignal }): Requested;
  /** Worker. Admit once, then perform one Pump; admission failure has no handle. */
  requestPump(to: HostObject, m: Message, now: bigint, o?: PumpOptions & { signal?: AbortSignal }): PumpedRequest;
  broadcast(m: Message): string; // the broadcast id
  /**
   * Queued. Asks whether something may happen (ADR 0031). Aborting the signal
   * before the Verdict is sealed queues cancel-delivery and settles it
   * "undecided"; aborting after does nothing.
   */
  decide(to: HostObject, m: Message, o?: { signal?: AbortSignal }): Deciding;
  /** Queued. Settles once every recipient has sealed. */
  decideBroadcast(m: Message, o?: { signal?: AbortSignal }): Deciding;
  /** Queued. A Host call of a Function Value, shaped like request. */
  call(fn: Value, args: Value[], o?: { signal?: AbortSignal; limits?: LimitOverride }): Requested;
  /** Worker. Function admission and one Pump, retaining all ordinary Call options. */
  callPump(fn: Value, args: Value[], now: bigint, o?: PumpOptions & { signal?: AbortSignal; limits?: LimitOverride }): PumpedRequest;
  /** Worker. Synchronous. now is epoch microseconds; earlier than the last Pump's throws. */
  pump(now: bigint, o?: PumpOptions): PumpResult;
  /** Throws effects pending for live scopes, an enlisted participant or fatal effect uncertainty. */
  save(): Uint8Array; // the TS Core's Group also takes SaveOptions
  fingerprint(): Uint8Array; // the Group Fingerprint, 32 bytes
  /** Worker. The State Fingerprint, 32 bytes; throws effects pending as save() would, writing no Trace record. */
  stateFingerprint(): Uint8Array;
  /** Worker, and the Host Input `vars`. Reads the Group without changing it. */
  inspect(): Inspection;
  /** Worker. Detached Live Runs between Pumps, without a Host Input. */
  liveRuns(): LiveRun[];
  /** Worker. Review without driving or reserving the Group. Requires batch-reload-v1 on WASM. */
  preflightReload(candidates: readonly ReloadCandidate[]): ReloadPreflight;
  /** Worker. Only a prepared result claims the Host's attempt id and reserves the Group. */
  prepareReload(plan: ReloadPlan, attemptId: string): ReloadPreparation;
  /** Worker. Recover a prepared handle or its retained decision on this Group. */
  reloadAttempt(attemptId: string): ReloadAttempt;
  /** Worker. Release a terminal result and permanently retire the id. */
  releaseReloadAttempt(attemptId: string): void;
  /**
   * Queued, before the first Pump after a restore. Throws HostError "unknown call"
   * for a call that isn't pending, one already settled, or once the first Pump has
   * started. For adopt, returns the Call the Host answers or fails through.
   */
  settle(callId: string, s: Settlement): Call<any> | undefined;
}

export interface Inspection {
  heldTargets?: [kind: string, id: string][];
  scripts: ScriptView[]; // in load order
}
export interface ScriptView {
  name: string;
  disabledGrants?: string[]; // disabled named Grants, in code-point order; absent when empty
  forbidSuspension?: true;   // loaded with forbidSuspension; absent otherwise
  vars: [string, Value][]; // its Script Variables, in declaration order
  runs: RunView[];         // every Run that hasn't ended, in the order they started
  mailbox: MessageView[];  // in mailbox order
}

export type ReloadCandidate = { name: string; source: string };
export type ReloadChange = {
  added: string[];
  carried: string[];
  extensions: string[];
  identity: string;
  previous: string;
  removed: string[];
  script: string;
};
export type ReloadClause = {
  arity: number;
  deciding: boolean;
  policy?: "queued" | "dropping" | "replacing";
};
export type ReloadHandlers = {
  clauses: ReloadClause[];
  fallback: ReloadClause[];
};
export type ReloadFinding = {
  /** Original declaration. Offsets are UTF-16, and unit zero is the base Script. */
  range?: {
    col: number;
    end: number;
    line: number;
    start: number;
    unit: number;
  };
  script: string;
} & (
  | {
      kind: "duplicate" | "unknown" | "stopped" | "state too large";
      severity: "refusal";
    }
  | { diagnostic: Diagnostic; kind: "load"; severity: "refusal" }
  | { kind: "live run"; run: LiveRun; severity: "refusal" }
  | {
      candidate: string;
      current: string;
      kind: "identity";
      previous: string;
      severity: "refusal";
    }
  | { kind: "invocation"; location: string; severity: "refusal" }
  | {
      declaration: "constant" | "function" | "handler";
      kind: "removed declaration";
      name: string;
      severity: "warning";
    }
  | { kind: "removed variable"; name: string; severity: "warning" }
  | {
      identity: string;
      kind: "removed extension";
      position: number;
      severity: "warning";
    }
  | { kind: "function"; location: string; severity: "warning" }
  | {
      after: ReloadHandlers;
      arity: number;
      before: ReloadHandlers;
      destination: string;
      id?: string;
      kind: "message";
      name: string;
      queue: "mailbox" | "input";
      severity: "warning";
      uncertain: true;
    }
);
declare const reloadPlan: unique symbol;
export type ReloadPlan = { readonly [reloadPlan]: true };
export type ReloadReview = {
  changes: ReloadChange[];
  findings: ReloadFinding[];
};
export type ReloadPreflight = ReloadReview &
  ({ plan: ReloadPlan; status: "ready" } | { status: "refused" });
export type PublishedReload = {
  changed: string[];
  reports: Report[];
  status: "published";
};
export type AbortedReload = { status: "aborted" };
export type PreparedReload = ReloadReview & {
  abort(): AbortedReload;
  attemptId: string;
  carried: { script: string; variables: [string, Value][] }[];
  publish(): PublishedReload;
  status: "prepared";
};
export type ReloadPreparation =
  PreparedReload | (ReloadReview & { status: "stale" });
export type ReloadAttempt = PreparedReload | PublishedReload | AbortedReload;

export interface LiveRun {
  id: string;
  script: string;
  status: RunView["status"];
  target?: [kind: string, id: string];
}
export interface RunView {
  id: string;
  status: "ready" | "suspended" | "parked" | "preempted";
  handler: string;   // its Handler, or the display form of the Function Value it runs
  wait?: string;     // suspended: the `seg` end reason it suspended at (chapter 11)
  until?: bigint;    // suspended: its deadline, if it has one
  calls?: string[];  // suspended: the calls, replies or Join Members it waits for; absent when empty
}
export interface MessageView {
  delivery?: string; // absent for a message a Script sent
  from?: string;     // for a message a Script sent, the call or Run that sent it
  message: Message;
}

// ---------------------------------------------------------------------------
// Script
// ---------------------------------------------------------------------------

export interface Counters {
  fuelTotal: number; allocTotal: number; runs: number; faults: number;
  persistentState: number; mailboxLen: number;
}

export interface Script {
  readonly name: string;
  /** Worker. A fresh map of kept names and Operations, including revoked and disabled Grants. */
  grants(): Record<string, string[]>;
  /** Worker. Fresh snapshot; chapter 9 defines lifetime totals and current state. */
  counters(): Counters;
  /** Worker. Throws LoadError. keepMailbox keeps the mailbox, a rewound message included (ADR 0068). */
  reload(source: string, carry: CarryOver, o?: { keepMailbox?: boolean }): Report[];
  /** Worker. A reused name throws HostError "name reused". */
  extend(source: string): void;
  /** Queued. stop, cancelRun and rewindRun land by the running Pump's next Host crossing. */
  stop(reason: string): void;
  cancelRun(runId: string): void;
  /** Puts a Run still in its first Segment back in the mailbox as its message (ADR 0068). */
  rewindRun(runId: string): void;
  revoke(grantName: string): void;
  deliver(m: Message): string;
  request(m: Message, o?: { signal?: AbortSignal }): Requested;
  /** Queued. request({ name, args }).result: the answer only, with no id or signal. */
  invoke(name: string, ...args: Value[]): Promise<Value>;
  /** Worker. Request this Script and perform exactly one Pump. */
  requestPump(m: Message, now: bigint, o?: PumpOptions & { signal?: AbortSignal }): PumpedRequest;
  decide(m: Message, o?: { signal?: AbortSignal }): Deciding;
}

// ---------------------------------------------------------------------------
// Reports (ADR 0015)
// ---------------------------------------------------------------------------

export type Outcome =
  | "completed" | "errored" | "limit fault" | "cancelled"
  | "unhandled" | "dropped" | "effect failed";

export interface Location { unit: string; line: number; col: number; handler: string; pc: number }

export interface EffectFailure {
  script: string;
  run: string;
  grant: string;
  segment: string;
  phase: "abandon" | "begin" | "commit" | "rollback";
  status: "failed" | "unknown";
  scope?: string; // abandonment only
  detail?: string; // Host-only, not covered by parity
}

/** Ordinary Host Delivery ancestry; retained across forwarding and saves. */
export interface RunAncestry {
  rootDelivery: string;
  parentRun?: string; // absent for a root Run
  parentCall?: string; // present when spawned through a call
}
export interface RunStarted extends RunAncestry {
  kind: "run started";
  script: string;
  run: string;
  delivery?: string;
  selector?: string; // absent for a Function Value invocation
  fn?: Value; // present instead of selector for a Function Value invocation
  args: Value[];
}
export interface RunDiscarded extends RunAncestry {
  kind: "run discarded";
  script: string;
  run: string;
  reason: string; // stop, reload, library replacement, variables-only restore, or rewind
}
export interface RunAccounting extends RunAncestry {
  kind: "run accounting";
  script: string;
  run: string;
  fuel: number; // lifetime cumulative, including observation/cleanup charges
  state: "live" | "terminal" | "discarded";
}
export interface CausalWork {
  kind: "causal work";
  rootDelivery: string;
  liveRuns: number;
  queuedMessages: number;
  discardedMessages: number; // cumulative lifecycle discards, not normal consumption
}

export type Report =
  | { kind: "host error"; code: HostErrorCode; detail?: string; delivery?: string } // drain-time Host refusal; detail is outside parity; delivery names a refused Delivery, Request or Decision
  | ChargeResult
  | { kind: "broadcast drained"; broadcast: string; recipients: string[] }
  | { kind: "broadcast cancelled"; broadcast: string }
  | RunStarted | RunDiscarded | RunAccounting | CausalWork
  | {
      kind: "run end";
      script: string;
      run?: string; // absent for a Delivery cancelled before it started
      delivery?: string;
      broadcast?: string;
      handler?: string; // absent with run
      fallback?: boolean; // a Fallback Handler clause ran it; handler is then the message's Selector
      outcome: Outcome;
      effect?: EffectFailure; // effect failed: the failure that prevented commit
      cleanupFailed?: { code: string } | { limit: "cleanup" | "alloc" | "persistent" | "depth" | "pattern" | "join" };
      result?: Value;
      error?: ScriptError;
      limit?: "fuel" | "alloc" | "persistent" | "depth" | "pattern" | "join" | "cleanup";
      at?: Location;
      fuel: number;
      alloc: number;
    }
  | {
      kind: "stop";
      script: string;
      reason: string; // the Host's, or "owner disposed"
      discardedRuns: string[];
      droppedMessages: string[];
      pendingCalls: string[];
    }
  | { kind: "unhandled"; delivery: string; message: Message; target?: HostObject }
  | ({ kind: "effect failure" } & EffectFailure)
  | { kind: "call failed"; script: string; call: string; operation: OperationRef; detail: string }
  | ({ kind: "decided" } & Decided);

// ---------------------------------------------------------------------------
// Save and restore (ADR 0008)
// ---------------------------------------------------------------------------

/** Options are a native TS extension; other Cores, including TS/WASM, retain save(). */
export interface SaveOptions { sources?: "embedded" | "external" }
export interface ScriptCodeRequest {
  name: string;
  /** Base source identity first, then extensions in saved order. */
  identities: readonly string[];
}
export interface ScriptSources { source: string; extensions?: readonly string[] }
export interface RestoreOptions extends GroupOptions {
  libraries: Library[];
  grants(script: string, name: string): Grant<any> | undefined;
  /** An id it can't resolve restores as a disposed Host Object. */
  resolve(kind: string, id: string): { native: unknown } | undefined;
  onMismatch: "reject" | "variables only" | "reload changed";
  /** With "reload changed", keep each changed Script's mailbox, as Reload's keepMailbox does; ignored otherwise. */
  keepMailbox?: boolean;
  /** Native TS external-source snapshots only; called synchronously once per Script. */
  scriptSources?(request: ScriptCodeRequest): ScriptSources | undefined;
}
export interface PendingCall { id: string; script: string; grant: string; operation: OperationRef; args: Value[] }
export interface RestoreResult {
  reports: Report[]; // accounting baseline, including saved work discarded on restore
  variablesOnly: boolean;
  reloaded: string[]; // the Scripts a Partial Restore rebuilt, in load order
  pending: PendingCall[]; // unsettled at the first Pump fails as `call lost`
  discardedRuns: string[];
  disposed: [kind: string, id: string][]; // the Host Objects that didn't resolve
  // A variables-only restore also lists what it discarded (10-save-and-restore.md).
  droppedMessages: string[];
  abandonedCalls: string[];
}
export type Settlement =
  | { answer: Value }
  | { fail: ScriptError }
  | { reissue: true }
  | { adopt: true };

// ---------------------------------------------------------------------------
// Host Manifest (ADR 0028)
// ---------------------------------------------------------------------------

export interface MessageDecl {
  name: string;
  args?: Shape[];
  receivers?: ObjectKind[];
  description?: string;
  examples?: string[]; // NorthTalk source, each sending this message
}
export interface ManifestSpec {
  kind: string;
  version: string;
  grants: Record<string, Grant<any>>;
  libraries?: Library[];
  messages?: MessageDecl[];
  objectKinds?: ObjectKind[];
  objects?: Record<string, ObjectKind>;
  /** True when the Host supplies a musical clock; written as `musicalTime: true`. */
  musicalTime?: boolean;
  /** The Owner Kind: one of objectKinds, the kind of this kind of Script's `me`. Tooling only. */
  ownerKind?: ObjectKind;
}
/** Deterministic JSON. A pure function of the definitions; never includes bindings. */
export declare function exportManifest(m: ManifestSpec): string;

// ---------------------------------------------------------------------------
// Notification helper: @northtalk/ts/notify (chapters 7, 9 and 10)
// These declarations belong to the helper module, not the Core package root.
// ---------------------------------------------------------------------------

export interface WatchLimits {
  watches: number;
  watchSize: number;
  pending: number;
  pendingSize: number;
}
export interface RouterOptions {
  /** Told after each admitted Notification; must not call the router. */
  admitted?(group: Group): void;
  limits(store: string): WatchLimits;
  /** Read under the Store's synchronization. */
  revision(store: string): string;
}
/** Entries are "<script>.<grant>.<watch>", in the order of watches. */
export interface RoutingResult { restored: string[]; dropped: string[]; resynced: string[] }
export interface NotificationRouter {
  watch(call: Call<string>, name: string, prefix: string, message: string): void;
  unwatch(call: Call<string>, name: string): void;
  release(context: GrantContext<string>): void;
  /** Applies the commit under the Store's synchronization; returns changed keys. */
  commit(store: string, apply: () => readonly string[]): void;
  /** After each Pump returns; true while the Group still has pending work. */
  pumped(group: Group): boolean;
  detach(group: Group): void;
  /** A checkpoint; throws effects pending as Group.save does. */
  save(group: Group, o?: SaveOptions): Uint8Array;
  restore(core: Pick<Core, "restore">, checkpoint: Uint8Array, o: RestoreOptions):
    { group: Group; result: RestoreResult; routing: RoutingResult };
}
export declare function createRouter(o: RouterOptions): NotificationRouter;
/** Value Encoding comparison; a missing key and Nothing are one state. */
export declare function changed(before?: Value, after?: Value): boolean;

// ---------------------------------------------------------------------------
// Driver helper: @northtalk/ts/driver (chapter 9, Outside parity)
// These declarations belong to the helper module, not the Core package root.
// ---------------------------------------------------------------------------

/** A suspending call whose Host run Promise had not settled when close stopped waiting. */
export interface PendingOperation {
  readonly callId: string;
  readonly grantName: string;
  readonly scriptName: string;
}
export interface AutoDriveOptions {
  /** Bounds close's wait for run Promises, in milliseconds; then close reports and resolves. Defaults to no bound. */
  closeTimeoutMs?: number;
  /** Epoch microseconds; defaults to Date.now(). Readings never go backwards. */
  clock?: () => bigint;
  /** A Pump that threw. The driver keeps going. */
  onError?: (error: unknown) => void;
  /** The calls still pending when closeTimeoutMs expired; their late results are ignored. */
  onCloseTimeout?: (pending: PendingOperation[]) => void;
  /** Called after each Pump returns; may make worker calls. */
  onPump?: (result: PumpResult) => void;
  pump?: PumpOptions;
  /** Calls fire at the deadline; returns a cancel function. Defaults to setTimeout. */
  setDeadline?: (at: bigint, fire: () => void) => () => void;
}
export interface Drive {
  /** Stops all loaded Scripts, drains, waits for run Promises (bounded by closeTimeoutMs), then stops scheduling.
   * A Prepared Reload rejects close with "reload busy" before shutdown starts. */
  close(reason?: string): Promise<void>;
  /** Equivalent to close(), with the default reason "Host shutdown". */
  [Symbol.asyncDispose](): Promise<void>;
  /** Resolves when no Pump is scheduled or running. A deferred Pump counts as scheduled. A future deadline alone counts as idle. */
  idle(): Promise<void>;
  /** Schedules one Pump on a later macrotask. */
  ready(): void;
  /** Cancels scheduling without stopping Scripts. Does not interrupt an active close. */
  stop(): void;
}
export type DrivenGroupOptions = Omit<GroupOptions, "onReady"> & AutoDriveOptions;
/** Creates a Group with readiness wired before returning. The factory owns onReady. */
export declare function newDrivenGroup(core: Pick<Core, "newGroup">, o: DrivenGroupOptions): { drive: Drive; group: Group };
/** For an existing Group whose onReady calls the returned driver's ready method. */
export declare function autoDrive(group: Group, o?: AutoDriveOptions): Drive;

// ---------------------------------------------------------------------------
// Helpers: @northtalk/ts and @northtalk/ts/wasm (chapter 9, Outside parity)
// ---------------------------------------------------------------------------

/** Host-supplied argument and result types are not checked at runtime. */
export type InlineFunction = (...args: never[]) => unknown;
export type InlineOperation = InlineFunction
  | { arity?: number; fn: InlineFunction }
  | { arity?: number; async: InlineFunction; maxPendingMs?: number };
/**
 * Defines a Capability per key and grants all Operations, at zero cost, with
 * value Shapes, no Argument Labels and command: true. Arguments use default
 * fromValue; results use toValue(result, { numbers: 'integer' }). Conversion
 * failures raise invalid value in the Script; callback exceptions retain the
 * ordinary Host callback behavior. Arity is fn.length unless overridden, even
 * for async functions. An async callback receives the call's AbortSignal last;
 * its maxPendingMs defaults to the Group's maxWaitMs. Both TS entry points export this Helper.
 */
export declare function inlineGrants(capabilities: Readonly<Record<string, Readonly<Record<string, InlineOperation>>>>): Record<string, Grant<void>>;

/** Untyped calls accept plain data and safe-integer JS numbers. */
export type Handlers = {
  [name: string]: (...args: (PlainValue | number | bigint)[]) => Promise<PlainValue>;
};
/** T describes handlers without runtime checking. */
export type ScriptWithHandlers<T = Handlers> = Script & { readonly handlers: T };
/**
 * Converts each argument with toValue(arg, { numbers: 'integer' }), invokes the
 * message and converts its answer with default fromValue options. Conversion
 * failures reject with invalid value naming the one-based argument position;
 * invoke rejections pass through unchanged. The Host must still drive the Group.
 * Symbols, then, Object.prototype names and invalid message names read undefined.
 */
export declare function handlersOf<T = Handlers>(script: Script): T;
export type DrivenGroup = Omit<Group, "load"> & Pick<Drive, "close" | typeof Symbol.asyncDispose> & {
  load<T = Handlers>(o: LoadOptions): ScriptWithHandlers<T>;
};
/** Root export: omitting core lazily requests the process-wide TS Core. */
export type CreateGroupOptions = DrivenGroupOptions & { core?: Core };
/**
 * Creates a driven Group with the driver's close and async disposal semantics.
 * The /wasm export requires core: its options are DrivenGroupOptions & { core: Core }.
 * Loaded Scripts have handlers; Core, Group and Script themselves gain no members (ADR 0130).
 */
export declare function createGroup(o: CreateGroupOptions): DrivenGroup;
