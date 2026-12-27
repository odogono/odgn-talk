import {
  RunAccountingTable,
  type AccountingCensus,
  type AccountingReport,
  type RunAncestry,
} from './run-accounting';
export type {
  RunAncestry,
  RunStarted,
  RunDiscarded,
  RunAccounting,
  CausalWork,
} from './run-accounting';
import { validMessageSelector } from './selectors';
import { DebugController, machineDebug, type DebugPause } from './debug';
// The embedding interface's Group (chapter 9) for the Core's implemented
// subset: Load, Deliver and Request to a Script, Pump with Fuel Slices and a
// Fuel cap, and Inspect, writing chapter 11's Trace as it goes. Turns follow
// chapter 5's scheduler.
import { partSize, sizeOf } from './costs';
import { invoke, type Group, type Script } from './embedding';
import {
  HostError,
  LoadError,
  MailboxFull,
  ScriptError,
  scriptError,
  sendFailed,
  type HostErrorCode,
  ScriptError as HostScriptError,
} from './errors';
import { formatInstant, isInstant } from './dates';
import { lowerTree } from './lowering';
import {
  defaultLimits,
  deliver as dispatch,
  loadScript,
  type CodePosition,
  type LimitName,
  type Limits,
  type Outcome,
  type Resumption,
  type RunRecord as MachineRunRecord,
  Run,
  type RunHost,
  type Suspension,
  type Script as Loaded,
  type ClauseMismatch,
} from './machine';
import {
  abandon,
  memberTimerAction,
  Waits,
  type JoinWait as WaitJoin,
  type Pending as WaitPending,
  type Timer as WaitTimer,
  type TimerAction as WaitTimerAction,
  type Waiter as WaitWaiter,
} from './waits';
import {
  type Grant,
  type Call,
  type ChargeRequest,
  type ChargeResult,
  type ReleaseReason,
  type CapabilityDef,
  decodeShape,
  diagnosticRecord,
  shapeDiagnostics,
} from './capabilities';
import { isMusicalClock, MUSICAL_CLOCK } from './standard-capabilities';
import { languageVersion, costModel } from './generated/machine';
import { canonicalJSON, grantData } from './manifest';
import {
  compareNames,
  encodeGroup,
  retainedRunRecords,
  stateFingerprint,
  type GroupSnapshot,
} from './group-snapshot';
import {
  advanceDebugPump,
  createDebugController,
  type GroupDebugHost,
} from './group-debug';
import { restoreGroup, type GroupRestoreHost } from './group-restore';
import { hexBytes } from './save-format';
import { compareCallIds, parseCallId } from './call-id';
import {
  makeObject,
  propertyChecks,
  stateOf,
  type HostObject,
  type ObjectKind,
  type ObjectState,
} from './objects';
import { operationUses, type GrantDecls } from './effects';
import type { SemanticTree } from './semantic';
import type { ExistingName } from './checker';
import type { Code } from './machine';
import { viewSource } from './view';
import { sha256 } from './sha256';
import { checkDecisionCalls } from './decisions';
import {
  codeIdentity,
  compileKey,
  codeOf,
  replacementLibraries,
  identityOf,
  linksOf,
  loadOrReject,
  prepare,
  rangesOf,
  stdlibNames,
  type Library,
  type OperationRef,
} from './library';
import { BatchReload, type Publication } from './batch-reload';
import { reviewReload, type Replacement } from './reload-review';
import type { ReloadCandidate, ReloadPlan } from './reload-types';
import {
  deferPump,
  pauseDriving,
  resumeDriving,
  refreshDeadline,
} from './driver-deadline';
import { idList, recordLine, traceValue } from './trace';
import { ScriptError as OpScriptError } from './operations';
import {
  functionsBelongTo,
  displayText,
  listValues,
  map,
  nothing,
  num,
  requireArgs,
  requireValue,
  text,
  Value,
} from './values';
import { compareText } from './text';
import { nextRandom, seedState } from './random';
import { baseLengths, lastWaits, markRest, waitOrders } from './save-marks';
import { microsOf } from './save-runs';
import type { CodeUnit } from './code-unit';

// Process-wide compiled code. Checks and initialisation still happen for every
// load, since Grants, limits, bindings and Script state aren't code identity.
const compiledScripts = new Map<string, CodeUnit>();

export type GroupOptions = {
  /**
   * The Host's musical clock, from `musicalClockCapability`, which a `wait`
   * in a Musical Unit calls; without one it raises `no musical time`
   * (chapter 9, The musical clock).
   */
  musicalClock?: CapabilityDef<unknown>;
  name: string;
  /**
   * Called once per queued Host Input. Don't pump inside it.
   * Inputs queued during a Pump notify in a microtask after it returns.
   */
  onReady?(): void;
  /**
   * Seeds the generator `random` draws from, a whole number 0 to 2^64 - 1;
   * 0 when absent (chapter 7, Random numbers).
   */
  seed?: bigint;
  /** Receives each Trace line, without its LF. */
  trace?: (line: string) => void;
};
/**
 * TS-internal, and not exported from the package: the Trace records a
 * Session Host follows its Runs through (ADR 0045), as typed values.
 */
export type RunEvent =
  | {
      /** Suspended: the calls, replies or Join Members it still waits for. */
      calls: string[];
      /** At a start, its Delivery. */
      delivery?: string;
      end: string;
      how: 'start' | 'resume' | 'continue';
      k: 'seg';
      run: string;
      until?: bigint;
    }
  | { call: string; k: 'call'; run: string }
  | { args: Value[]; k: 'unhandled'; message: string; run?: string }
  | {
      delivery?: string;
      error?: Value;
      k: 'run';
      outcome: string;
      run: string;
    };
/**
 * TS-internal, and not exported from the package: how a Session Host follows
 * a TS Core Group (ADR 0045). The Group calls `connect` once, when the port
 * attaches, with the controls only the Session drives.
 */
export type SessionPort = {
  connect(controls: SessionControls): void;
  runs(r: RunEvent): void;
  values(tree: unknown): void;
};
export type SessionControls = {
  /** Whether Host Inputs wait for the next Pump (chapter 12, The foreground). */
  queuedInputs(): boolean;
  /** Settles a Call the Session's message layer answered. */
  reply(id: string, reply: Resumption): void;
};
/** The TS Core's own options, beyond the embedding interface's. */
export type TsGroupOptions = GroupOptions & { session?: SessionPort };
export type TsRestoreOptions = RestoreOptions & { session?: SessionPort };
export type LoadOptions = {
  /** Refuse any possible Suspension Point as `can't suspend here`; kept by Reload, Extend, Library replacement and restore (ADR 0178). */
  forbidSuspension?: boolean;
  /** Its Grants, by the name the Script uses for each. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a Grant of any binding, as talk.ts has it.
  grants?: Readonly<Record<string, Grant<any>>>;
  /** Keep only Operations used by this source and its Libraries. */
  grantsAsUsed?: boolean;
  limits?: Partial<Limits>;
  name: string;
  /** Its well-known Host Objects, by the name the Script uses. */
  objects?: Readonly<Record<string, HostObject>>;
  /** The Host Object it owns: the start of its Message Path. */
  owner?: HostObject;
  source: string;
};
export type LimitOverride = Partial<
  Pick<Limits, 'fuelPerRun' | 'allocPerRun' | 'maxWaitMs' | 'maxJoin'>
>;
export type Message = { args?: Value[]; limits?: LimitOverride; name: string };
// The Host can reuse its message after admission. Keep review, Trace and
// eventual dispatch on the same arguments and limits even across a reload.
const copyMessage = (m: Message): Message => ({
  name: m.name,
  args: m.args?.slice(),
  limits: m.limits && { ...m.limits },
});
export type Verdict = 'allowed' | 'vetoed' | 'undecided';
export type Decided = {
  broadcast?: string;
  delivery?: string;
  undecided: { outcome: RunOutcome; run?: string; script: string }[];
  verdict: Verdict;
  vetoes: { reason: Value; run: string; script: string }[];
};
export type Deciding = { decided: Promise<Decided>; id: string };
export type Requested = { id: string; result: Promise<Value> };
/** Admission failure has no handle. A refused Pump retains the admitted Request. */
export type PumpedRequest =
  | { admitted: false; error: unknown }
  | {
      admitted: true;
      pump: { ok: true; result: PumpResult } | { error: unknown; ok: false };
      requested: Requested;
    };
/** Native TS only; the Zig-backed adapter retains its own save format. */
export type SaveOptions = { sources?: 'embedded' | 'external' };
export type ScriptCodeRequest = {
  /** Base source first, then extensions in their saved order. */
  identities: readonly string[];
  name: string;
};
export type ScriptSources = { extensions?: readonly string[]; source: string };
export type RestoreOptions = GroupOptions & {
  grants(script: string, name: string): Grant<unknown> | undefined;
  /** With "reload changed", keep each changed Script's mailbox, as Reload's keepMailbox does; ignored otherwise. */
  keepMailbox?: boolean;
  libraries: readonly Library[];
  onMismatch: 'reject' | 'variables only' | 'reload changed';
  resolve(kind: string, id: string): { native: unknown } | undefined;
  /** Native TS external-source snapshots only. Different code requires a variables-only or Partial Restore. */
  scriptSources?(request: ScriptCodeRequest): ScriptSources | undefined;
};
export type PendingCall = {
  args: Value[];
  grant: string;
  id: string;
  operation: { capability: string; operation: string };
  script: string;
};
export type RestoreResult = {
  abandonedCalls: string[];
  discardedRuns: string[];
  disposed: [string, string][];
  droppedMessages: string[];
  pending: PendingCall[];
  /** The Scripts a Partial Restore rebuilt from their new code, in load order. */
  reloaded: string[];
  reports: Report[];
  variablesOnly: boolean;
};
export type Settlement =
  | { answer: Value }
  | { fail: HostScriptError }
  | { reissue: true }
  | { adopt: true };
export type CarryOver = 'reset variables' | 'carry variables';
export type CancellationOptions = { signal?: AbortSignal };
export type PumpOptions = { fuelCap?: number; fuelSlice?: number };
export type RunOutcome =
  | 'completed'
  | 'errored'
  | 'limit fault'
  | 'cancelled'
  | 'unhandled'
  | 'dropped'
  | 'effect failed';
/** The Trace's name for a limit a Limit Fault or failed cleanup passed. */
export type LimitWord =
  'fuel' | 'alloc' | 'persistent' | 'depth' | 'pattern' | 'join' | 'cleanup';
/** Where a Run ended: a code position and its source position. */
export type Location = {
  col: number;
  handler: string;
  line: number;
  pc: number;
  unit: string;
};
export type EffectFailure = {
  detail?: string;
  grant: string;
  phase: 'abandon' | 'begin' | 'commit' | 'rollback';
  run: string;
  scope?: string;
  script: string;
  segment: string;
  status: 'failed' | 'unknown';
};
export type Report =
  | { broadcast: string; kind: 'broadcast drained'; recipients: string[] }
  | { broadcast: string; kind: 'broadcast cancelled' }
  | AccountingReport
  | ChargeResult
  | {
      code: HostErrorCode;
      delivery?: string;
      detail?: string;
      kind: 'host error';
    }
  | ({ kind: 'effect failure' } & EffectFailure)
  | {
      alloc: number;
      /** `errored`: the raise no Unwind Table entry caught; `limit fault`: the faulting instruction. */
      at?: Location;
      broadcast?: string;
      cleanupFailed?: { code: string } | { limit: Exclude<LimitWord, 'fuel'> };
      delivery?: string;
      effect?: EffectFailure;
      error?: ScriptError;
      /** Set when a Fallback Handler clause ran it; `handler` is then the Selector. */
      fallback?: boolean;
      fuel: number;
      handler?: string;
      kind: 'run end';
      limit?: LimitWord;
      outcome: RunOutcome;
      result?: Value;
      run?: string;
      script: string;
    }
  | {
      /** The Host Delivery's id; absent for a message a Script sent. */
      delivery?: string;
      kind: 'unhandled';
      message: Message;
      /** The object it was delivered to; absent when addressed to a Script. */
      target?: HostObject;
    }
  | {
      call: string;
      /** What the Host did wrong; the Script saw only `host error`. */
      detail: string;
      kind: 'call failed';
      operation: OperationRef;
      script: string;
    }
  | {
      discardedRuns: string[];
      droppedMessages: string[];
      kind: 'stop';
      pendingCalls: string[];
      reason: string;
      script: string;
    }
  | ({ kind: 'decided' } & Decided);
type RunEnd = Extract<Report, { kind: 'run end' }>;
export type CancelCausalWorkResult = {
  nextDeadline?: bigint;
  reports: Report[];
};
export type PumpResult = {
  fuelUsed: number;
  /** The earliest deadline the next Pump could fire, if there is one. */
  nextDeadline?: bigint;
  reports: Report[];
  state: 'idle' | 'sliced' | 'stopped' | 'rewound';
};
/** A snapshot of lifetime work and current retained state. */
export type Counters = {
  allocTotal: number;
  faults: number;
  fuelTotal: number;
  mailboxLen: number;
  persistentState: number;
  runs: number;
};
export type LiveRun = {
  id: string;
  script: string;
  status: RunView['status'];
  target?: [kind: string, id: string];
};
export type RunView = {
  /** Suspended: the calls, replies or Join Members it still waits for. */
  calls?: string[];
  handler: string;
  id: string;
  status: 'preempted' | 'ready' | 'suspended' | 'parked';
  /** Suspended: its deadline, as its `seg` record's `until` gives it. */
  until?: bigint;
  /** Suspended: the `seg` end reason it suspended at. */
  wait?: string;
};
export type MessageView = {
  /** Absent for a message a Script sent. */
  delivery?: string;
  /** For a message a Script sent, the call or Run that sent it. */
  from?: string;
  message: Message;
};
export type Inspection = {
  heldTargets?: [string, string][];
  scripts: {
    disabledGrants?: string[];
    forbidSuspension?: true;
    mailbox: MessageView[];
    name: string;
    runs: RunView[];
    vars: [string, Value][];
  }[];
};

// The Trace's names for the limits a Limit Fault can pass (chapter 11).
const faultNames: Partial<Record<LimitName, LimitWord>> = {
  cleanupBudget: 'cleanup',
  fuelPerRun: 'fuel',
  allocPerRun: 'alloc',
  persistentState: 'persistent',
  callDepth: 'depth',
  patternSize: 'pattern',
  maxJoin: 'join',
};
const limitWord = (limit: LimitName): LimitWord => {
  const word = faultNames[limit];
  if (!word) {
    throw new Error(`no Limit Fault passes ${limit}`);
  }
  return word;
};
const overridable = new Set([
  'fuelPerRun',
  'allocPerRun',
  'maxWaitMs',
  'maxJoin',
]);

export type Decision = {
  ballots: Ballot[];
  broadcast: boolean;
  discarded?: boolean;
  id: string;
  /** Rejects a Decision refused at drain (Target Retirement). */
  reject?: (e: Error) => void;
  resolve: (v: Decided) => void;
  settled?: boolean;
  unsubscribe?: () => void;
};
export type Ballot = {
  decision: Decision;
  /** Its recipient Delivery's id. */
  delivery?: string;
  result?: {
    undecided?: Decided['undecided'][number];
    verdict: Verdict;
    veto?: Decided['vetoes'][number];
  };
};
export type Delivery = {
  ancestry?: RunAncestry;
  args: Value[];
  /** The object whose Owning Script holds it, which it climbs on from. */
  at: ObjectState | null;
  ballot?: Ballot;
  broadcast?: string;
  /** The failed message, for an internal `error` Delivery. */
  during?: Value;
  fn?: Value;
  /** For a message a Script sent, the sending Run. */
  from: string | null;
  /** The delivery id; a message a Script sent has none. */
  id: string | null;
  limits: LimitOverride;
  message: string;
  /** The current path starts here; a climb excludes the last owner that handled it. */
  path?: { after: boolean; from: ObjectState };
  /** For a `send … and wait`, the sender's call id, which the Run's end settles. */
  reply: string | null;
  request: { reject: (e: Error) => void; resolve: (v: Value) => void } | null;
  /** The object it was addressed to: `the target` all the way up. */
  target: ObjectState | null;
  unsubscribe?: () => void;
};
export type Running = {
  cleanupReady?: boolean;
  delivery: Delivery;
  id: string;
  parked?: boolean;
  recordsWritten?: number;
  /** Ready to resume from a Suspension Point, not a preemption. */
  resuming: boolean;
  /** Rewound while it ran: its turn ends and its message goes back (ADR 0068). */
  rewound?: boolean;
  run: Run;
  selected?: boolean;
};
// Only the final /r<n> identifies the Run. Script names may contain /r.
const runNumber = (id: string) => {
  const match = /\/r([1-9]\d*)$/.exec(id);
  if (!match) {
    throw new Error(`Invalid Run id ${id}`);
  }
  return Number(match[1]);
};

// Whether two Runs took the same clause, for its Queueing Policy. A Fallback
// Handler clause is one clause whatever the message (ADR 0064).
const sameClause = (a: Running, b: Running): boolean =>
  a.run.fallback === b.run.fallback &&
  (a.run.fallback || a.delivery.message === b.delivery.message) &&
  a.run.clauseNumber === b.run.clauseNumber;
export type Timer = WaitTimer<Running, ScriptState>;
export type TimerAction = WaitTimerAction<Running, ScriptState>;
export type JoinWait = WaitJoin<Running, ScriptState>;
export type Pending = WaitPending<Running, ScriptState>;
export type Waiter = WaitWaiter<Running, ScriptState>;
type SourceUnit = {
  identity: string;
  imports: readonly Library[];
  source: string;
  tree: SemanticTree;
};
export type ScriptState = {
  /** Work charged to Runs that have ended or been discarded. */
  allocTotal: number;
  debt: number;
  disabled: Set<string>;
  faults: number;
  /** Loaded with `forbidSuspension`, which its later code is checked under too. */
  forbidSuspension: boolean;
  fuelTotal: number;
  grants: ReadonlyMap<string, Grant<unknown>>;
  handle: TsScript;
  identity: string;
  /** Deliveries queued to it that the next Pump drains. */
  incoming: number;
  limits: Limits;
  loaded: Loaded;
  name: string;
  /** The well-known Host Objects the Host bound at load, by name. */
  objects: Readonly<Record<string, HostObject>>;
  /** The object it owns, if any. */
  owner: ObjectState | null;
  parked: Running[];
  /** Messages waiting for dispatch, and a preempted Run at its head. */
  queue: (Delivery | Running)[];
  revoked: Set<string>;
  runs: number;
  stopped: boolean;
  stopReason?: string;
  /** Its suspended Runs, which Persistent State counts. */
  suspended: Set<Running>;
  /** Grant names without a Host implementation in this restored Group. */
  unbound: Set<string>;
  units: SourceUnit[];
};
export type InputAction =
  | { code: string; k: 'refusal' }
  | { k: 'record' }
  | { id: string; k: 'cancel-delivery' }
  | { id: string; k: 'cancel-run'; name: string }
  | { id: string; k: 'rewind-run'; name: string }
  | { k: 'stop'; name: string; reason: string }
  | { grant: string; k: 'revoke'; name: string }
  | { fuel: number; id: string; k: 'answer'; value: Value }
  | { detail?: string; error: HostScriptError | null; id: string; k: 'fail' }
  | {
      delivery: Delivery;
      k: 'delivery';
      state: ScriptState | null;
      to: string | ObjectState;
    }
  | {
      decision?: Decision;
      id: string;
      k: 'broadcast';
      m: Message;
      recipients?: { delivery: Delivery; s: ScriptState }[];
    }
  | { child: ObjectState; k: 'set-parent'; up: ObjectState | null }
  | { k: 'dispose'; state: ObjectState }
  | {
      blocked: boolean;
      control: 'hold' | 'release' | 'cancel' | 'retire';
      k: 'target';
      state: ObjectState;
    }
  | { id: string; k: 'settle'; settlement: Settlement }
  | { k: 'charge'; q: QueuedCharge };
// An admitted charge request, until the Pump that processes it ends.
type QueuedCharge = {
  call: string;
  fuel: number;
  id: string;
  result?: ChargeResult;
  settle: (result: ChargeResult) => void;
};
export type QueuedInput = {
  action: InputAction;
  line: string | (() => string);
  traced?: boolean;
  urgent?: boolean;
};

// Each granted Operation's mode, Ask Word, argument Shapes, labels and `command` flag, for the
// load checks and Host Command resolution.
const declarationsOf = (
  grants: ReadonlyMap<string, Grant<unknown>>,
): GrantDecls =>
  Object.fromEntries(
    // No source can name the musical clock's Grant (chapter 9).
    [...grants]
      .filter(([name]) => name !== MUSICAL_CLOCK)
      .map(([name, grant]) => [
        name,
        Object.fromEntries(
          [...grant.ops].map(op => {
            const decl = grant.capability.operations.get(op)!;
            return [
              op,
              {
                mode: decl.mode,
                ...(decl.mode !== 'fire-and-forget' && decl.ask === 'for'
                  ? { ask: 'for' as const }
                  : {}),
                args: decl.args ?? [],
                ...(decl.labels?.length ? { labels: decl.labels } : {}),
                ...(decl.command ? { command: true } : {}),
              },
            ];
          }),
        ),
      ]),
  );

const keepOperations = (
  grant: Grant<unknown>,
  names: ReadonlySet<string>,
): Grant<unknown> => {
  const kept = new Set([...grant.ops].filter(name => names.has(name)));
  for (const name of kept) {
    const op = grant.capability.operations.get(name)!;
    if (op.mode === 'immediate' && op.scope && 'opens' in op.scope) {
      if (!grant.ops.has(op.scope.abandon)) {
        throw new HostError(
          'invalid value',
          'An opener requires granted abandonment',
        );
      }
      kept.add(op.scope.abandon);
    }
  }
  // A `send` is known to be remote only when it runs, so a `peer` Grant
  // that can `reach` or `expose` keeps `post` and `call`, and one that can
  // `expose` keeps `caller` (chapter 7, `peer`).
  if (grant.capability.name === 'peer') {
    const also = [
      ...(kept.has('reach') || kept.has('expose') ? ['post', 'call'] : []),
      ...(kept.has('expose') ? ['caller'] : []),
    ];
    for (const name of also) {
      if (grant.ops.has(name)) {
        kept.add(name);
      }
    }
  }
  return { ...grant, ops: kept };
};

const usedOperations = (tree: SemanticTree, imports: readonly Library[]) => {
  const used = new Map<string, Set<string>>();
  for (const { capability, operation } of [
    ...operationUses(tree.root),
    ...imports.flatMap(library => library.needs),
  ]) {
    const operations = used.get(capability) ?? new Set<string>();
    operations.add(operation);
    used.set(capability, operations);
  }
  return used;
};

const availableGrants = (s: ScriptState) =>
  new Map([...s.grants].filter(([name]) => !s.revoked.has(name)));

/**
 * What a Script handle reaches its Group through: the Group's Script-only
 * operations, which aren't on the Group itself.
 */
type ScriptChannel = {
  combine: TsGroup['combine'];
  counters: TsGroup['scriptCounters'];
  extend: TsGroup['extend'];
  grants: TsGroup['scriptGrants'];
  queueCancelRun: TsGroup['queueCancelRun'];
  queueDecision: TsGroup['queueDecision'];
  queueDelivery: TsGroup['queueDelivery'];
  queueRevoke: TsGroup['queueRevoke'];
  queueRewindRun: TsGroup['queueRewindRun'];
  queueStop: TsGroup['queueStop'];
  reload: TsGroup['reload'];
  watchCancellation: TsGroup['watchCancellation'];
};

/** A handle for calls addressed to one Script. */
export class TsScript implements Script {
  constructor(
    private readonly group: ScriptChannel,
    readonly name: string,
  ) {}
  /** Worker. A snapshot of kept Operations, including revoked Grants. */
  grants(): Record<string, string[]> {
    return this.group.grants(this.name);
  }
  /** Worker. Lifetime totals and current state, without draining inputs. */
  counters(): Counters {
    return this.group.counters(this.name);
  }
  /** Queued. Returns the delivery id. */
  deliver(m: Message): string {
    return this.group.queueDelivery('deliver', this.name, m, null).id!;
  }
  /** Queued. Asks for a Verdict sealed in a Pump. */
  decide(m: Message, o?: CancellationOptions): Deciding {
    return this.group.queueDecision(this.name, m, o);
  }
  /** Queued. Settles when a Pump ends the Run, or rejects with `send failed`. */
  request(m: Message, o?: CancellationOptions): Requested {
    let settle!: Delivery['request'];
    const result = new Promise<Value>((resolve, reject) => {
      settle = { resolve, reject };
    });
    // The Host may never read a failed result.
    result.catch(() => {});
    const delivery = this.group.queueDelivery('request', this.name, m, settle);
    this.group.watchCancellation(delivery, o?.signal);
    return { id: delivery.id!, result };
  }
  /** Queued. A Request for the answer only; use `request` for its id or a signal. */
  invoke(name: string, ...args: Value[]): Promise<Value> {
    return invoke(this, name, args);
  }
  /** Worker. Request this Script and perform exactly one Pump. */
  requestPump(
    m: Message,
    now: bigint,
    o?: PumpOptions & CancellationOptions,
  ): PumpedRequest {
    return this.group.combine(() => this.request(m, o), now, o);
  }
  reload(
    source: string,
    carry: CarryOver,
    o?: { keepMailbox?: boolean },
  ): Report[] {
    return this.group.reload(this.name, source, carry, o?.keepMailbox);
  }
  extend(source: string): void {
    this.group.extend(this.name, source);
  }
  stop(reason: string): void {
    this.group.queueStop(this.name, reason);
  }
  cancelRun(runId: string): void {
    this.group.queueCancelRun(this.name, runId);
  }
  /** Queued, landing as cancelRun does (ADR 0068). */
  rewindRun(runId: string): void {
    this.group.queueRewindRun(this.name, runId);
  }
  /** Queued. In-flight calls are left to the Host. */
  revoke(grantName: string): void {
    this.group.queueRevoke(this.name, grantName);
  }
}

export class TsGroup implements Group {
  private session: SessionPort | null = null;
  private readonly channel: ScriptChannel = {
    combine: (admit, now, o) => this.combine(admit, now, o),
    counters: name => this.scriptCounters(name),
    extend: (name, source) => this.extend(name, source),
    grants: name => this.scriptGrants(name),
    queueCancelRun: (name, id) => this.queueCancelRun(name, id),
    queueDecision: (name, m, o) => this.queueDecision(name, m, o),
    queueDelivery: (...a) => this.queueDelivery(...a),
    queueRevoke: (name, grant) => this.queueRevoke(name, grant),
    queueRewindRun: (name, id) => this.queueRewindRun(name, id),
    queueStop: (name, reason) => this.queueStop(name, reason),
    reload: (...a) => this.reload(...a),
    watchCancellation: (delivery, signal) =>
      this.watchCancellation(delivery, signal),
  };
  readonly name: string;
  private readonly trace: ((line: string) => void) | undefined;
  private readonly onReady: (() => void) | undefined;
  private readonly scripts: ScriptState[] = [];
  private readonly libraryMap = new Map<string, Library>();
  private readonly waits = new Waits<Running, ScriptState>();
  private readonly functionGroup = {};
  private readonly objects = new Map<string, ObjectState>();
  // The reports of the Pump draining the input queue.
  private drainReports: Report[] = [];
  private readonly accounting = new RunAccountingTable();
  private discardReason = 'stop';
  private inputs: QueuedInput[] = [];
  // How many of `inputs` are urgent, and how many are ordinary charge
  // requests, so a turn's checks need not scan the queue.
  private urgentInputs = 0;
  private chargeInputs = 0;
  private deliveries = 0;
  private broadcasts = 0;
  /**
   * Each Run's issued call ids' ranges, for the Group's lifetime, with
   * whether their calls may request charges (Metered Operations).
   */
  private issued = new Map<string, [number, number, boolean][]>();
  /** The last charge request id issued. */
  private chargeCounter = 0;
  /** Admitted charge requests whose futures haven't settled, in order. */
  private charges: QueuedCharge[] = [];
  /** How many waits have been set: the next wait's order. */
  private waitOrder = 0;
  /** The name a restored Group's save gave it, which its saves keep. */
  private savedName: string | undefined;
  private saves = 0;
  private lastClock: bigint | null = null;
  private randomState = seedState(0n);
  /** The musical clock's Grant, which every Script holds (chapter 9). */
  private musicalClock: Grant<unknown> | undefined;
  private pumping = false;
  private finishingPump = false;
  private combining = false;
  private combinedAdmission = false;
  private cleaning = false;
  private effectStateUnknown = false;
  private terminalReports: (() => void)[] | null = null;
  private active: { records: number; running: Running; s: ScriptState } | null =
    null;
  private activeStop: (() => void) | null = null;
  /** A Rewind landed in this Pump, which returns at once (ADR 0068). */
  private rewound = false;
  private drainingTrace: string[] | null = null;
  private debugController: DebugController | null = null;
  private debugPump: Generator<DebugPause, PumpResult> | null = null;

  /**
   * The next `random(n)` draw from the Group's generator; `commit` advances
   * the generator past it (chapter 7, Random numbers).
   */
  private drawRandom(n: bigint): { commit(): void; value: bigint } {
    const next = nextRandom(this.randomState, n);
    return {
      value: next.value,
      commit: () => {
        this.randomState = next.state;
      },
    };
  }

  private ancestry(d: Delivery): RunAncestry {
    return this.accounting.ancestryOf(d);
  }

  private accountStart(s: ScriptState, r: Running) {
    this.drainReports.push(
      this.accounting.startRun(r.delivery, s.name, r.id, r.run.fuel),
    );
  }

  private accountEnd(
    r: Running,
    state: 'terminal' | 'discarded',
    reason?: string,
  ) {
    const discarded = this.accounting.endRun(
      r.delivery,
      r.id,
      r.run.fuel,
      state,
      reason,
    );
    if (discarded) {
      this.drainReports.push(discarded);
    }
  }

  private accountDrop(d: Delivery) {
    this.accounting.dropDelivery(d);
  }

  /**
   * The Group's live work, for the accounting table: each live Run's Fuel,
   * and each root's queued messages, in mailboxes and queued Host Deliveries.
   * A queued Broadcast has no recipients until it drains.
   */
  private census(): AccountingCensus {
    const fuel = new Map<string, number>();
    const queued = new Map<string, number>();
    const count = (d: Delivery) => {
      const a = this.ancestry(d);
      queued.set(a.rootDelivery, (queued.get(a.rootDelivery) ?? 0) + 1);
    };
    for (const s of this.scripts) {
      for (const item of s.queue) {
        if ('run' in item) {
          fuel.set(item.id, item.run.fuel);
        } else {
          count(item);
        }
      }
      for (const r of s.suspended) {
        fuel.set(r.id, r.run.fuel);
      }
      for (const r of s.parked) {
        fuel.set(r.id, r.run.fuel);
      }
    }
    for (const input of this.inputs) {
      if (input.action.k === 'delivery') {
        count(input.action.delivery);
      }
    }
    return { fuel, queued };
  }

  private flushAccounting(reports: Report[]) {
    reports.push(...this.accounting.flush(this.census()));
  }

  /** TS tooling only, outside the embedding interface and Trace parity. */
  debug(): DebugController {
    return (this.debugController ??= createDebugController(this.debugHost()));
  }

  private debugHost(): GroupDebugHost {
    return {
      clearPump: () => {
        this.debugPump = null;
        this.active = null;
        this.activeStop = null;
        this.pumping = false;
        this.finishingPump = false;
      },
      controller: () => this.debugController,
      extension: this.extension.bind(this),
      findRun: this.findRun.bind(this),
      hostFor: this.hostFor.bind(this),
      inspection: this.inspection.bind(this),
      libraryMap: this.libraryMap,
      loadPrepared: this.loadPrepared.bind(this),
      pump: () => this.debugPump,
      scripts: this.scripts,
      // A Debugger Choice's line lands where its pause stopped the Pump.
      writeInput: line =>
        this.pushInput({ line, urgent: true, action: { k: 'record' } }),
    };
  }

  private attachSession(port: SessionPort) {
    this.session = port;
    port.connect({
      queuedInputs: () => this.inputs.length > 0,
      reply: (id, reply) => this.settleReply(id, reply),
    });
  }

  /** Worker. A Fingerprint covers code, declarations, limits and `forbidSuspension`, never state. */
  fingerprint(): Uint8Array {
    this.workerBoundary();
    const scripts = [...this.scripts].sort(byName).map(s => ({
      name: s.name,
      identity: s.identity,
      grants: Object.fromEntries(
        [...s.grants]
          .sort(([a], [b]) => compareNames(a, b))
          .map(([name, grant]) => [name, grantData(grant)]),
      ),
      limits: Object.fromEntries(
        Object.keys(defaultLimits).map(name => [
          name,
          s.limits[name as LimitName],
        ]),
      ),
      // Only when set, so that existing Fingerprints don't change (ADR 0178).
      ...(s.forbidSuspension ? { forbidSuspension: true } : {}),
    }));
    return hexBytes(
      sha256(
        canonicalJSON({
          language: languageVersion,
          costModel: costModel.version,
          libraries: [...this.libraryMap.values()]
            .sort(byName)
            .map(l => [l.name, identityOf(l)]),
          scripts,
        }),
      ),
    );
  }

  save(o: SaveOptions = {}): Uint8Array {
    this.worker();
    if (
      o.sources !== undefined &&
      o.sources !== 'embedded' &&
      o.sources !== 'external'
    ) {
      throw new HostError('invalid value', 'Unknown snapshot source mode');
    }
    const id = `s${++this.saves}`;
    if (this.effectsPending()) {
      this.trace?.(recordLine('save', [id], [], true));
      this.trace?.(
        recordLine(
          'refused',
          [],
          [['code', JSON.stringify('effects pending')]],
        ),
      );
      throw new HostError('effects pending');
    }
    const bytes = encodeGroup({
      ...this.snapshot(),
      sources: o.sources ?? 'embedded',
    });
    // A saved target control needs its FIFO position as well as any early
    // block. Do not select Broadcast recipients before the actual drain.
    if (this.inputs.some(i => i.action.k === 'target')) {
      this.traceAdmissions(this.inputs.slice());
    }
    this.trace?.(recordLine('save', [id], [], true));
    return bytes;
  }

  // Broadcast recipients are deliberately absent until the actual drain.
  private admissionLines(input: QueuedInput): string[] {
    const a = input.action;
    const line =
      a.k === 'broadcast'
        ? recordLine(
            a.decision ? 'decide-broadcast' : 'broadcast',
            [a.id],
            messageFields(a.m),
            true,
          )
        : typeof input.line === 'string'
          ? input.line
          : input.line();
    return a.k === 'refusal'
      ? [line, recordLine('refused', [], [['code', JSON.stringify(a.code)]])]
      : [line];
  }

  private traceAdmissions(inputs: readonly QueuedInput[]) {
    for (const input of inputs) {
      if (input.traced) {
        continue;
      }
      input.traced = true;
      if (this.trace) {
        for (const line of this.admissionLines(input)) {
          this.trace(line);
        }
      }
    }
  }

  /** Worker. Checks pending effects without taking a save or writing Trace. */
  stateFingerprint(): Uint8Array {
    this.workerBoundary();
    if (this.effectsPending()) {
      throw new HostError('effects pending');
    }
    return stateFingerprint(this.snapshot());
  }

  private effectsPending(): boolean {
    return (
      this.effectStateUnknown ||
      this.charges.length > 0 ||
      this.waits
        .awaitedCalls(() => this.holders(), compareCallIds)
        .some(([id]) => this.issuedEligibility(id) === true) ||
      this.scripts.some(
        s =>
          !!this.findRun(s, r => r.run.hasOpenScopes || r.run.hasParticipant),
      )
    );
  }

  private snapshot(): Omit<GroupSnapshot, 'sources'> {
    return {
      accounting: this.accounting.exportSave(this.census()),
      accountingRows: this.accounting,
      broadcasts: this.broadcasts,
      deliveries: this.deliveries,
      discardedDecisions: this.discardedDecisions,
      fingerprint: this.fingerprint(),
      inputs: this.inputs,
      issued: this.issued,
      chargeCounter: this.chargeCounter,
      lastClock: this.lastClock,
      libraries: this.libraryMap,
      name: this.savedName ?? this.name,
      objects: this.objects,
      randomState: this.randomState,
      saves: this.saves,
      scripts: this.scripts,
      waitOrder: this.waitOrder,
      waits: this.waits,
    };
  }

  /** Build and check the complete replacement before publishing the Group. */
  static restore(
    bytes: Uint8Array,
    o: TsRestoreOptions,
  ): { group: TsGroup; result: RestoreResult } {
    return restoreGroup(bytes, o, opts => {
      const group = new TsGroup(opts);
      return { group, host: group.restoreHost() };
    });
  }

  private restoreHost(): GroupRestoreHost {
    return {
      accountDrop: this.accountDrop.bind(this),
      accountEnd: this.accountEnd.bind(this),
      accounting: this.accounting,
      accumulateRunCosts: this.accumulateRunCosts.bind(this),
      ancestry: this.ancestry.bind(this),
      applyExtension: this.applyExtension.bind(this),
      assign: fields => {
        Object.assign(this, fields);
      },
      attachSession: this.attachSession.bind(this),
      broadcastLine: this.broadcastLine.bind(this),
      deliveryLine: this.deliveryLine.bind(this),
      discardedDecisions: this.discardedDecisions,
      failMap,
      fingerprint: this.fingerprint.bind(this),
      flushAccounting: this.flushAccounting.bind(this),
      forgetWait: this.forgetWait.bind(this),
      functionGroup: this.functionGroup,
      hostFor: this.hostFor.bind(this),
      issued: this.issued,
      keepOperations,
      libraryMap: this.libraryMap,
      load: this.load.bind(this),
      mailboxSize: this.mailboxSize.bind(this),
      musicalClock: this.musicalClock,
      name: this.name,
      objects: this.objects,
      pendingOperations: this.pendingOperations.bind(this),
      persistentState: this.persistentState.bind(this),
      reportStop: this.reportStop.bind(this),
      route: this.route.bind(this),
      runsOf: this.runsOf.bind(this),
      scripts: this.scripts,
      setInputs: this.setInputs.bind(this),
      settleLine,
      waits: this.waits,
    };
  }

  /**
   * Tooling: each of a Script's code units by identity, with its named
   * functions' Declaration Documentation, so a Session Host can keep it
   * for Function Values that go stale (chapter 9, `script-units`).
   */
  scriptUnitDocs(name: string): [string, Map<string, string>][] {
    const s = this.scripts.find(x => x.name === name);
    return (s?.loaded.units ?? []).map(u => [
      u.identity,
      new Map(
        u.unit.bodies.flatMap(b =>
          b.kind === 'function' && b.doc
            ? [[b.name, b.doc] as [string, string]]
            : [],
        ),
      ),
    ]);
  }

  /**
   * Tooling, any time; not a Host Input. Whether any loaded code, or a
   * Library it links, declares a Recovery Offer, so a debugger can wait to
   * watch for a Recovery Pause until one could come (ADR 0196).
   */
  declaresOffers(): boolean {
    const seen = new Set<Code>();
    const offers = (code: Code): boolean =>
      !seen.has(code) &&
      (seen.add(code),
      !!code.unit.offers?.length || [...code.libraries.values()].some(offers));
    return (
      this.scripts.some(s => s.loaded.units.some(offers)) ||
      [...this.libraryMap.values()].some(l => offers(codeOf(l)))
    );
  }

  /** The code units restored Runs may name. */
  private discardedDecisions: Decision[] = [];
  private unsettled = new Set<string>();
  private restored = false;

  private drainCharges = new Map<ScriptState, number>();

  /** Queued, and accepted only before the restored Group's first Pump. */
  settle(id: string, settlement: Settlement): Call<unknown> | undefined {
    if ('adopt' in settlement || 'reissue' in settlement) {
      this.requireUnreserved();
    }
    const line = settleLine(id, settlement);
    const pending = this.pendingCall(id);
    if (!this.restored || !this.unsettled.has(id) || !pending) {
      this.recordRefusal(line, 'unknown call');
      throw new HostError('unknown call');
    }
    const operation = this.pendingOperations().find(p => p.id === id)!;
    if ('adopt' in settlement && !pending.running.run.callAdoptable(id)) {
      this.recordRefusal(line, 'not adoptable');
      throw new HostError('not adoptable');
    }
    this.checkFunctionGroups(
      'answer' in settlement
        ? [settlement.answer]
        : 'fail' in settlement
          ? [failMap(settlement.fail)]
          : [],
      line,
    );
    this.unsettled.delete(id);
    this.queueInput({ line, action: { k: 'settle', id, settlement } });
    return 'adopt' in settlement
      ? pending.running.run.restoredCall(
          id,
          operation.grant,
          operation.args,
          false,
        ).call
      : undefined;
  }

  private applySettlement(id: string, settlement: Settlement) {
    if ('answer' in settlement) {
      this.settleReply(id, { k: 'answer', value: settlement.answer, fuel: 0 });
      return;
    }
    if ('fail' in settlement) {
      this.settleReply(id, { k: 'fail', error: settlement.fail });
      return;
    }
    if ('adopt' in settlement) {
      return;
    }
    const pending = this.pendingCall(id);
    if (!pending) {
      return;
    }
    const operation = this.pendingOperations().find(p => p.id === id)!;
    const records = pending.running.run.records.length;
    const before = pending.running.run.fuel;
    const failure = pending.running.run.restoredCall(
      id,
      operation.grant,
      operation.args,
      true,
    ).failure;
    this.drainCharges.set(
      pending.s,
      (this.drainCharges.get(pending.s) ?? 0) +
        pending.running.run.fuel -
        before,
    );
    this.writeRecords(pending.running, records);
    this.landUrgentInputs();
    // A preempted Join body's fault is a Stretch resumed for it, as a
    // suspended Run's is (#1413).
    if (failure?.k === 'wake' && !pending.running.run.suspended) {
      pending.running.resuming = true;
    }
    if (failure) {
      this.settleReply(id, failure);
    }
  }

  // Whether an issued call may request charges; undefined if never issued.
  private issuedEligibility(id: string): boolean | undefined {
    const call = parseCallId(id);
    if (!call) {
      return undefined;
    }
    const { runId, n } = call;
    return this.issued
      .get(runId)
      ?.find(([first, last]) => first <= n && n <= last)?.[2];
  }

  /**
   * Queues a charge request for an issued call (Metered Operations). A call
   * the Group never issued is `unknown call`; an ineligible one, an invalid
   * amount or a second unresolved request is `invalid value`, with no id.
   */
  private requestCharge(call: string, fuel: number): ChargeRequest {
    this.requireUnreserved();
    const valid = Number.isSafeInteger(fuel) && fuel >= 0;
    const eligible = this.issuedEligibility(call);
    const code =
      eligible === undefined
        ? 'unknown call'
        : !valid || !eligible || this.charges.some(q => q.call === call)
          ? 'invalid value'
          : null;
    if (code) {
      const line = recordLine(
        'charge-request',
        [call],
        [['fuel', valid ? String(fuel) : '"invalid"']],
        true,
      );
      // Behind a queued charge request, it waits to be written after it.
      if (this.chargeInputs > 0) {
        this.combinedAdmission = false;
        this.pushInput({ line, action: { k: 'refusal', code } });
      } else {
        this.recordRefusal(line, code);
      }
      throw new HostError(code);
    }
    const id = `q${++this.chargeCounter}`;
    let settle!: (result: ChargeResult) => void;
    const result = new Promise<ChargeResult>(resolve => {
      settle = resolve;
    });
    const q: QueuedCharge = { id, call, fuel, settle };
    this.charges.push(q);
    this.queueInput({
      line: recordLine(
        'charge-request',
        [call, id],
        [['fuel', String(fuel)]],
        true,
      ),
      action: { k: 'charge', q },
    });
    return { id, result };
  }

  // A charge request's outcome, as the Pump drains it: spent, a Fuel Limit
  // Fault ending the call's Run at once, or inactive.
  private drainCharge(q: QueuedCharge) {
    const pending = this.pendingCall(q.call);
    const status = pending
      ? pending.running.run.requestedCharge(q.call, q.fuel)
      : 'inactive';
    q.result = {
      kind: 'charge result',
      request: q.id,
      call: q.call,
      fuel: q.fuel,
      status,
    };
    this.trace?.(
      recordLine(
        'charge-result',
        [q.call, q.id],
        [
          ['fuel', String(q.fuel)],
          ['status', status],
        ],
      ),
    );
    this.drainReports.push(q.result);
    if (status === 'accepted') {
      const s = pending!.s;
      this.drainCharges.set(s, (this.drainCharges.get(s) ?? 0) + q.fuel);
    } else if (status === 'limit') {
      this.endFaulted(pending!.s, pending!.running);
    }
  }

  // Each processed request's future, once its Pump has ended.
  private settleCharges() {
    const done = this.charges.filter(q => q.result);
    this.charges = this.charges.filter(q => !q.result);
    for (const q of done) {
      q.settle(q.result!);
    }
  }

  // A waiting Run a charge request faulted ends with no Stretch: its fault,
  // abandonments, cleanup and terminal records only.
  private endFaulted(s: ScriptState, running: Running) {
    const run = running.run;
    const outcome = run.ended!;
    this.debugController?.ended(run);
    this.forgetWait(s, running);
    s.queue = s.queue.filter(item => item !== running);
    this.writeEnding(running, outcome);
    this.finalizeEffects(running);
    if (run.effectStateUnknown) {
      this.stopUnknownEffects();
    }
    this.writeCancellationAbandons(run);
    const { handler, fallback } = this.handlerOf(s, running, outcome);
    this.endRun(s, running, run.ended!, this.drainReports, handler, fallback);
  }

  private pendingCall(
    id: string,
  ): { running: Running; s: ScriptState } | undefined {
    return this.waits.awaited(id, () => this.holders());
  }

  // Every Run of every Script, with its Script.
  private *holders(): Generator<{ running: Running; s: ScriptState }> {
    for (const s of this.scripts) {
      for (const running of this.runsOf(s)) {
        yield { running, s };
      }
    }
  }

  private pendingOperations(): PendingCall[] {
    return this.waits
      .awaitedCalls(() => this.holders(), compareCallIds)
      .flatMap(([id, pending]) => {
        const context = pending.running.run.pendingCall(id)?.call;
        if (!context) {
          return [];
        }
        const [grant, operation] = context.opName.split('.');
        const args = pending.running.run.records.find(
          r => r.kind === 'call' && r.id === id,
        );
        return [
          {
            id,
            script: pending.s.name,
            grant: grant!,
            operation: {
              capability: pending.s.grants.get(grant!)!.capability.name,
              operation: operation!,
            },
            args: args?.kind === 'call' ? args.args : [],
          },
        ];
      });
  }

  /** A Request's signal lives until its Run ends; a Decision's until its seal. */
  private watchCancellation(delivery: Delivery, signal?: AbortSignal) {
    if (!signal) {
      return;
    }
    const cancel = () => {
      if (!delivery.ballot?.result) {
        this.cancelDelivery(delivery.id!);
      }
    };
    delivery.unsubscribe = () => signal.removeEventListener('abort', cancel);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) {
      cancel();
    }
  }

  /** Queue the Host Input produced by aborting a Request, Decision or Host call. */
  cancelDelivery(id: string): void {
    this.queueInput({
      line: recordLine('cancel-delivery', [id], [], true),
      action: { k: 'cancel-delivery', id },
    });
  }

  private cancelDeliveryNow(id: string) {
    for (const s of this.scripts) {
      for (const item of [...s.queue, ...s.suspended, ...s.parked]) {
        const d = 'run' in item ? item.delivery : item;
        if ((d.id !== id && d.broadcast !== id) || d.ballot?.result) {
          continue;
        }
        if ('run' in item) {
          this.cancelRunning(s, item);
        } else {
          this.cancelQueued(s, d);
        }
      }
    }
  }

  private cancelQueued(s: ScriptState | null, d: Delivery) {
    if (s) {
      s.queue = s.queue.filter(q => q !== d);
    }
    d.unsubscribe?.();
    if (d.id) {
      this.trace?.(
        recordLine(
          'run',
          [],
          [
            ['outcome', 'cancelled'],
            ['delivery', d.id],
            ['broadcast', d.broadcast ?? null],
            ['fn', d.fn ? traceValue(d.fn) : null],
            ['fuel', '0'],
            ['alloc', '0'],
          ],
        ),
      );
      this.drainReports.push({
        kind: 'run end',
        script: s?.name ?? '',
        ...(d.id ? { delivery: d.id } : {}),
        ...(d.broadcast ? { broadcast: d.broadcast } : {}),
        outcome: 'cancelled',
        fuel: 0,
        alloc: 0,
      });
    }
    this.seal(d, {
      verdict: 'undecided',
      undecided: { script: s?.name ?? '', outcome: 'cancelled' },
    });
    this.answer(d, { kind: 'cancelled' });
  }

  private targetOf(s: ScriptState, d: Delivery) {
    return d.fn ? null : (d.target ?? s.owner);
  }

  private blocked(s: ScriptState, d: Delivery) {
    const o = this.targetOf(s, d);
    return o?.held || !!o?.blocks;
  }

  // Preemption retains the current Segment's exclusive turn (ADR 0004).
  private eligible(s: ScriptState) {
    return s.queue.findIndex(q =>
      'run' in q
        ? (!q.resuming && !q.cleanupReady) || !this.blocked(s, q.delivery)
        : !this.blocked(s, q),
    );
  }

  private cancellingWork = false;

  private nextDeadline() {
    const next = this.waits.next();
    if (next === null || isInstant(next)) {
      return next;
    }
    return this.lastClock !== null && next < this.lastClock
      ? this.lastClock
      : null;
  }

  cancelCausalWork(ids: readonly string[]): CancelCausalWorkResult {
    this.worker();
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) {
      throw new HostError('invalid value');
    }
    const line = recordLine(
      'cancel-causal-work',
      [],
      [['ids', traceValue(listValues(ids.map(id => text(id))))]],
      true,
    );
    const invalid = ids.some(id => !/^[bd][1-9]\d*$/.test(id));
    const code = invalid
      ? 'invalid value'
      : ids.some(id => this.accounting.ambiguous(id))
        ? 'unknown broadcast ancestry'
        : null;
    if (code) {
      this.recordRefusal(line, code);
      throw new HostError(code);
    }
    const roots = new Set(ids);
    for (const [root, b] of this.accounting.broadcasts) {
      if (roots.has(b)) {
        roots.add(root);
      }
    }
    const inputs = this.inputs.slice();
    const selected = new Set(
      inputs.filter(({ action: a }) =>
        a.k === 'delivery'
          ? roots.has(this.ancestry(a.delivery).rootDelivery)
          : a.k === 'broadcast' && roots.has(a.id),
      ),
    );
    const parked = this.scripts.flatMap(s => s.parked.map(r => ({ s, r })));
    const reports: Report[] = [];
    const previous = this.drainReports;
    this.drainReports = reports;
    this.cancellingWork = true;
    try {
      this.traceAdmissions(inputs);
      this.trace?.(line);
      this.sweepWork((_, d) => roots.has(this.ancestry(d).rootDelivery));
      if (!this.effectStateUnknown) {
        for (const input of selected) {
          const a = input.action;
          if (a.k === 'delivery') {
            if (a.state) {
              a.state.incoming--;
            }
            this.cancelQueued(a.state, a.delivery);
          } else if (a.k === 'broadcast') {
            this.trace?.(recordLine('broadcast-cancelled', [a.id], []));
            reports.push({ kind: 'broadcast cancelled', broadcast: a.id });
            if (a.decision) {
              a.decision.discarded = true;
              this.reportDecision(a.decision);
            }
          }
        }
        this.setInputs(this.inputs.filter(i => !selected.has(i)));
      }
      this.flushAccounting(reports);
    } finally {
      this.drainReports = previous;
      this.cancellingWork = false;
    }
    const next = this.nextDeadline();
    refreshDeadline(this, next ?? undefined);
    if (
      this.onReady &&
      parked.some(
        ({ s, r }) => s.queue.includes(r) && !this.blocked(s, r.delivery),
      )
    ) {
      queueMicrotask(() => this.onReady?.());
    }
    return { reports, ...(next === null ? {} : { nextDeadline: next }) };
  }

  private cancelTargetWork(state: ObjectState) {
    this.sweepWork((s, d) => this.targetOf(s, d) === state);
  }

  private sweepWork(selected: (s: ScriptState, d: Delivery) => boolean) {
    const runs = [...this.holders()]
      .filter(({ s, running }) => selected(s, running.delivery))
      .map(entry => ({
        ...entry,
        order: this.accounting.savedRow(entry.running.id)!.order,
      }))
      .sort((a, b) => a.order - b.order);
    for (const { s, running } of runs) {
      const { run } = running;
      const pending = run.discard(
        'cancelled',
        running.parked || running.resuming || running.cleanupReady,
      );
      this.finalizeEffects(running, true);
      if (run.effectStateUnknown) {
        this.stopUnknownEffects();
        return;
      }
      this.forgetWait(s, running);
      s.queue = s.queue.filter(q => q !== running);
      this.debugController?.ended(run);
      for (const id of pending) {
        this.trace?.(recordLine('abandon', [id], []));
      }
      const outcome: Outcome = { kind: 'cancelled' };
      const { handler, fallback } = this.handlerOf(s, running, outcome);
      this.endRun(s, running, outcome, this.drainReports, handler, fallback);
    }
    for (const s of this.scripts) {
      for (const q of s.queue) {
        if (!('run' in q) && selected(s, q)) {
          this.cancelQueued(s, q);
        }
      }
    }
  }

  private queueCancelRun(name: string, id: string): void {
    this.queueInput({
      urgent: true,
      line: recordLine('cancel-run', [id], [], true),
      action: { k: 'cancel-run', name, id },
    });
  }

  private queueRewindRun(name: string, id: string): void {
    this.queueInput({
      urgent: true,
      line: recordLine('rewind-run', [id], [], true),
      action: { k: 'rewind-run', name, id },
    });
  }

  private queueStop(name: string, reason: string): void {
    this.requireUnreserved();
    reason = text(reason).asText()!;
    this.queueInput({
      urgent: true,
      line: recordLine(
        'stop',
        [name],
        [['reason', JSON.stringify(reason)]],
        true,
      ),
      action: { k: 'stop', name, reason },
    });
  }

  private queueRevoke(name: string, grant: string): void {
    this.queueInput({
      line: recordLine('revoke', [name], [['grant', grant]], true),
      action: { k: 'revoke', name, grant },
    });
  }

  private applyInput(action: InputAction) {
    switch (action.k) {
      case 'record':
        // Only its line, written after the crossing that made it.
        break;
      case 'refusal':
        this.trace?.(
          recordLine('refused', [], [['code', JSON.stringify(action.code)]]),
        );
        break;
      case 'revoke': {
        const s = this.scripts.find(s => s.name === action.name)!;
        // No source names the musical clock's Grant, so nothing revokes it.
        if (
          action.grant !== MUSICAL_CLOCK &&
          s.grants.has(action.grant) &&
          !s.revoked.has(action.grant)
        ) {
          s.revoked.add(action.grant);
          this.releaseGrant(s, action.grant, 'revoke');
        }
        break;
      }
      case 'settle':
        this.applySettlement(action.id, action.settlement);
        break;
      case 'charge':
        this.drainCharge(action.q);
        break;
      case 'cancel-delivery':
        this.cancelDeliveryNow(action.id);
        break;
      case 'cancel-run': {
        const s = this.scripts.find(s => s.name === action.name)!;
        const running = this.findRun(s, r => r.id === action.id);
        if (running) {
          this.cancelRunning(s, running);
        }
        break;
      }
      case 'rewind-run': {
        const s = this.scripts.find(s => s.name === action.name)!;
        const running = this.findRun(s, r => r.id === action.id);
        if (running?.run.rewindable && !s.stopped) {
          this.rewindRunning(s, running);
        } else {
          this.trace?.(
            recordLine('note', [action.id], [['kind', 'not-rewindable']]),
          );
        }
        break;
      }
      case 'stop':
        this.stopState(
          this.scripts.find(s => s.name === action.name)!,
          action.reason,
        );
        break;
      case 'answer':
        this.settleReply(action.id, {
          k: 'answer',
          value: action.value,
          fuel: action.fuel,
        });
        break;
      case 'fail':
        this.settleReply(action.id, {
          k: 'fail',
          error: action.error,
          detail: action.detail,
        });
        break;
      case 'delivery': {
        const { state, to, delivery } = action;
        if (state) {
          state.incoming--;
        }
        if (
          delivery.fn &&
          !(delivery.fn.asFunction()!.code as { home: Loaded }).home.live
        ) {
          this.trace?.(
            recordLine('note', [delivery.id], [['kind', 'function-gone']]),
          );
          this.answer(delivery, { kind: 'function gone' });
          break;
        }
        if (typeof to === 'string') {
          this.acceptDelivery(state!, delivery);
          break;
        }
        if (to.retired) {
          this.refuseRetired(delivery);
          break;
        }
        const r = this.route(to);
        if (!r) {
          this.unhandled(delivery, this.drainReports);
        } else {
          this.acceptDelivery(r.s, { ...delivery, at: r.at });
        }
        break;
      }
      case 'broadcast':
        this.drainReports.push({
          kind: 'broadcast drained',
          broadcast: action.id,
          recipients: action.recipients!.map(({ delivery }) => delivery.id!),
        });
        for (const { s, delivery } of action.recipients!) {
          s.queue.push(delivery);
        }
        if (action.decision && !action.recipients!.length) {
          this.reportDecision(action.decision);
        }
        break;
      case 'set-parent': {
        const code = this.parentError(action.child, action.up);
        if (code) {
          this.drainReports.push({
            kind: 'host error',
            code,
            detail: 'invalid queued parent relationship',
          });
          this.trace?.(
            recordLine('refused', [], [['code', JSON.stringify(code)]]),
          );
        } else {
          action.child.parent = action.up;
        }
        break;
      }
      case 'target': {
        const { state, control, blocked } = action;
        if (blocked) {
          state.blocks = (state.blocks ?? 0) - 1;
        }
        if (control === 'hold' && state.disposed) {
          this.drainReports.push({ kind: 'host error', code: 'invalid value' });
          this.trace?.(
            recordLine('refused', [], [['code', '"invalid value"']]),
          );
          break;
        }
        if (control === 'retire') {
          this.retire(state);
          break;
        }
        if (control === 'cancel') {
          this.cancelTargetWork(state);
        }
        state.held = control === 'hold';
        break;
      }
      case 'dispose':
        action.state.disposed = true;
        if (action.state.owner) {
          this.stopState(
            this.scripts.find(s => s.name === action.state.owner)!,
            'owner disposed',
          );
        }
        if (action.state.held) {
          this.cancelTargetWork(action.state);
          action.state.held = false;
        }
        break;
    }
  }

  // A Script's Runs in id order. Each id's Run number is read once.
  private runsOf(s: ScriptState): Running[] {
    const runs: Running[] = [];
    for (const item of s.queue) {
      if ('run' in item) {
        runs.push(item);
      }
    }
    runs.push(...s.suspended, ...s.parked);
    if (runs.length < 2) {
      return runs;
    }
    return runs
      .map(r => ({ n: runNumber(r.id), r }))
      .sort((a, b) => a.n - b.n)
      .map(x => x.r);
  }

  // A Script's Run matching `match`, in no particular order: for a match that
  // is unique, or a check that one exists.
  private findRun(
    s: ScriptState,
    match: (r: Running) => boolean,
  ): Running | undefined {
    for (const item of s.queue) {
      if ('run' in item && match(item)) {
        return item;
      }
    }
    for (const r of s.suspended) {
      if (match(r)) {
        return r;
      }
    }
    return s.parked.find(match);
  }

  private forgetWait(s: ScriptState, running: Running) {
    s.suspended.delete(running);
    s.parked = s.parked.filter(r => r !== running);
    this.waits.forget(s, running);
  }

  private cancelRunning(s: ScriptState, running: Running) {
    if (running.run.cancelling || running.run.done) {
      return;
    }
    const records = running.run.records.length;
    const active = this.active?.running === running;
    this.cleaning = true;
    try {
      if (active) {
        running.run.cancel(running.parked || running.resuming);
      } else {
        running.run.prepareCancel(running.parked || running.resuming);
      }
    } finally {
      this.cleaning = false;
    }
    this.writeRecords(running, records);
    if (active) {
      this.active!.records = running.run.records.length;
    }
    if (running.run.effectStateUnknown) {
      this.stopUnknownEffects();
      return;
    }
    this.forgetWait(s, running);
    running.parked = false;
    running.cleanupReady = !active;
    if (!s.queue.includes(running)) {
      running.resuming = true;
      s.queue.push(running);
    }
  }

  /**
   * Roll back a Run's first Segment, end it and put its message back at the
   * head of the mailbox. The running Pump returns at once (ADR 0068).
   */
  private rewindRunning(s: ScriptState, running: Running) {
    this.rewound = true;
    // Before a parked or just-unparked Run resumes, other Runs may have
    // committed since its base was taken. It has no changes to undo.
    const pending = running.run.discard(
      'rewound',
      running.parked || running.resuming,
    );
    this.finalizeEffects(running, true);
    this.forgetWait(s, running);
    this.accumulateRunCosts(s, running.run);
    this.accountEnd(running, 'discarded', 'rewind');
    this.debugController?.ended(running.run);
    for (const id of pending) {
      this.trace?.(recordLine('abandon', [id], []));
    }
    s.parked = s.parked.filter(r => r !== running);
    s.queue = s.queue.filter(q => q !== running);
    s.queue.unshift(running.delivery);
    if (this.active?.running === running) {
      running.rewound = true;
    }
  }

  private stoppedDelivery(s: ScriptState, delivery: Delivery, run?: string) {
    delivery.unsubscribe?.();
    this.seal(delivery, {
      verdict: 'undecided',
      undecided: {
        script: s.name,
        ...(run ? { run } : {}),
        outcome: 'cancelled',
      },
    });
    this.answer(delivery, { kind: 'stopped' });
  }

  private stopState(
    s: ScriptState,
    reason: string,
    keepMailbox = false,
    releaseReason: ReleaseReason = 'stop',
  ) {
    if (s.stopped) {
      return;
    }
    s.stopped = true;
    s.loaded.live = false;
    s.stopReason = reason;
    const runs = this.runsOf(s);
    const mailbox = s.queue.filter((q): q is Delivery => !('run' in q));
    // A Reload that keeps the mailbox drops none of it (ADR 0068).
    const messages = keepMailbox ? [] : mailbox;
    const pendingCalls: string[] = [];
    for (const r of runs) {
      this.accumulateRunCosts(s, r.run);
      pendingCalls.push(
        ...r.run.discard('stopped', r.parked || r.resuming || r.cleanupReady),
      );
      this.finalizeEffects(r, true);
      this.forgetWait(s, r);
    }
    s.queue = keepMailbox ? mailbox : [];
    if (!this.effectStateUnknown && runs.some(r => r.run.effectStateUnknown)) {
      s.stopReason = 'effect state unknown';
      this.stopUnknownEffects(s, () =>
        this.reportStop(
          s,
          'effect state unknown',
          runs,
          messages,
          pendingCalls,
        ),
      );
      return;
    }
    const report = () =>
      this.reportStop(s, reason, runs, messages, pendingCalls, releaseReason);
    if (this.terminalReports) {
      this.terminalReports.push(report);
    } else if (this.active?.s === s) {
      this.activeStop = report;
    } else {
      report();
    }
  }

  private stopUnknownEffects(
    failedScript?: ScriptState,
    failedReport?: () => void,
  ) {
    if (this.effectStateUnknown) {
      return;
    }
    this.effectStateUnknown = true;
    const reports: (() => void)[] = [];
    this.terminalReports = reports;
    try {
      for (const s of this.scripts) {
        if (s === failedScript) {
          reports.push(failedReport!);
        } else {
          this.stopState(s, 'effect state unknown');
        }
      }
    } finally {
      this.terminalReports = null;
    }
    const publish = () => {
      for (const report of reports) {
        report();
      }
    };
    if (this.active) {
      this.activeStop = publish;
    } else {
      publish();
    }
  }

  private requireKnownEffects() {
    if (this.effectStateUnknown) {
      throw new HostError('effect state unknown');
    }
  }

  private grantRelease(s: ScriptState, name: string, reason: ReleaseReason) {
    const grant = s.grants.get(name);
    if (!grant?.capability.release) {
      return;
    }
    const release = grant.capability.release.bind(grant.capability, {
      group: this,
      scriptName: s.name,
      grantName: name,
      binding: grant.binding,
      now: this.lastClock ?? 0n,
      reason,
    });
    return () => {
      const cleaning = this.cleaning;
      this.cleaning = true;
      try {
        release();
      } catch {
        // Host cleanup is infallible from the Core's perspective.
      } finally {
        this.cleaning = cleaning;
      }
    };
  }

  private releaseGrant(s: ScriptState, name: string, reason: ReleaseReason) {
    this.grantRelease(s, name, reason)?.();
  }

  private releaseGrants(s: ScriptState, reason: ReleaseReason) {
    for (const name of [...s.grants.keys()].sort(compareText)) {
      this.releaseGrant(s, name, reason);
    }
  }

  private reportStop(
    s: ScriptState,
    reason: string,
    runs: Running[],
    messages: Delivery[],
    pendingCalls: string[],
    /** Null for a Partial Restore's Reload, whose `restore` record stands for it. */
    releaseReason: ReleaseReason | null = 'stop',
  ) {
    if (releaseReason) {
      this.releaseGrants(s, releaseReason);
      this.trace?.(
        recordLine(
          'stopped',
          [s.name],
          [
            ['reason', JSON.stringify(reason)],
            ['discarded', idList(runs.map(r => r.id))],
            ['dropped', idList(messages.flatMap(d => (d.id ? [d.id] : [])))],
            ['abandoned', idList(pendingCalls)],
          ],
        ),
      );
    }
    for (const r of runs) {
      this.accountEnd(
        r,
        'discarded',
        reason === 'reload'
          ? this.discardReason === 'library replacement'
            ? 'library replacement'
            : 'reload'
          : 'stop',
      );
    }
    for (const d of messages) {
      this.accountDrop(d);
    }
    this.drainReports.push({
      kind: 'stop',
      script: s.name,
      reason,
      discardedRuns: runs.map(r => r.id),
      droppedMessages: messages.flatMap(d => (d.id ? [d.id] : [])),
      pendingCalls,
    });
    for (const r of runs) {
      this.stoppedDelivery(s, r.delivery, r.id);
    }
    for (const d of messages) {
      this.stoppedDelivery(s, d);
    }
  }

  /**
   * A Partial Restore's Reload of a changed Script (ADR 0143). The rest of
   * the Group sees what a live Reload would give it, but no Host function
   * runs: this Script's Grants, Segments and scopes were never live here.
   * Its open Decision recipients are discarded, reported at the first Pump.
   */
  private dropStoppedMailbox(s: ScriptState) {
    const messages = s.queue.filter((q): q is Delivery => !('run' in q));
    s.queue = [];
    if (messages.length) {
      this.reportStop(s, s.stopReason!, [], messages, []);
    }
  }

  private acceptDelivery(s: ScriptState, delivery: Delivery) {
    this.ancestry(delivery);
    s.queue.push(delivery);
    if (s.stopped) {
      this.dropStoppedMailbox(s);
    }
  }

  // Refusal is immediate at the API; inside a Pump its records land at the
  // crossing alongside urgent controls, in the order the Host made them.
  private recordRefusal(line: string, code: string) {
    this.combinedAdmission = false;
    if (this.pumping) {
      this.pushInput({ line, urgent: true, action: { k: 'refusal', code } });
    } else {
      this.trace?.(line);
      this.trace?.(recordLine('refused', [], [['code', JSON.stringify(code)]]));
    }
  }

  // Keep early checks on paths that allocate ids, mutate state or record a
  // refusal before enqueueing. This last check denies new input kinds by default.
  private pushInput(input: QueuedInput) {
    if (this.batch.reserved) {
      const a = input.action;
      const completion =
        a.k === 'answer' ||
        a.k === 'fail' ||
        a.k === 'cancel-delivery' ||
        (a.k === 'settle' &&
          ('answer' in a.settlement || 'fail' in a.settlement));
      if (!completion || typeof input.line !== 'string') {
        throw new HostError('reload busy');
      }
    }
    this.inputs.push(input);
    if (input.urgent) {
      this.urgentInputs++;
    } else if (input.action.k === 'charge') {
      this.chargeInputs++;
    }
  }

  private setInputs(inputs: QueuedInput[]) {
    this.inputs = [];
    this.urgentInputs = 0;
    this.chargeInputs = 0;
    for (const input of inputs) {
      this.pushInput(input);
    }
  }

  private landUrgentInputs() {
    while (this.urgentInputs > 0) {
      const urgent = this.inputs.filter(i => i.urgent);
      this.inputs = this.inputs.filter(i => !i.urgent);
      this.urgentInputs = 0;
      for (const input of urgent) {
        if (this.trace) {
          this.trace(
            typeof input.line === 'string' ? input.line : input.line(),
          );
        }
        this.applyInput(input.action);
      }
    }
  }

  constructor(options: TsGroupOptions) {
    this.name = options.name;
    this.onReady = options.onReady;
    if (options.seed !== undefined) {
      if (options.seed < 0n || options.seed > 0xff_ff_ff_ff_ff_ff_ff_ffn) {
        throw new HostError(
          'invalid value',
          'A seed is a whole number 0 to 2^64 - 1',
        );
      }
      this.randomState = seedState(options.seed);
    }
    if (options.musicalClock !== undefined) {
      if (!isMusicalClock(options.musicalClock)) {
        throw new HostError(
          'invalid value',
          'A musical clock comes from musicalClockCapability',
        );
      }
      this.musicalClock = options.musicalClock.grant('all', undefined);
    }
    // Optional calls also skip formatting and Trace-only state traversal.
    this.trace = options.trace
      ? line => {
          if (this.drainingTrace) {
            this.drainingTrace.push(line);
          } else {
            options.trace!(line);
          }
        }
      : undefined;
    if (options.session) {
      this.attachSession(options.session);
    }
  }

  script(name: string): TsScript | undefined {
    return this.scripts.find(s => s.name === name)?.handle;
  }

  /** Any time, inside a Pump too. Its Scripts' names, in load order; not a Host Input. */
  scriptNames(): string[] {
    return this.scripts.map(s => s.name);
  }

  /**
   * Any time, inside a Pump too. The user Libraries it holds now, as
   * `restore` takes them, including those `replaceLibrary` recompiled
   * (chapter 9); not a Host Input, and not traced.
   */
  libraries(): Library[] {
    return [...this.libraryMap.values()];
  }

  // Notify once per accepted Host Input, including urgent inputs drained in this Pump.
  private queueInput(input: QueuedInput, notify = true): void {
    const landing = this.debugController?.current;
    // An input made at any pause lands there, between instructions, so its
    // line carries the instruction for replay (chapter 11).
    if (
      landing &&
      (input.action.k === 'stop' ||
        input.action.k === 'cancel-run' ||
        input.action.k === 'rewind-run') &&
      typeof input.line === 'string'
    ) {
      input.line += ` pc=${landing.pc}`;
    }
    this.pushInput(input);
    if (this.batch.reserved) {
      if (this.onReady) {
        deferPump(this);
      }
      this.deferredReady++;
      return;
    }
    if (!notify) {
      return;
    }
    if (this.onReady) {
      if (this.pumping || this.cleaning || this.cancellingWork) {
        // Host crossings may queue inputs. Notify after the Pump or replacement
        // returns, so a readiness callback cannot reenter lifecycle cleanup.
        queueMicrotask(() => this.onReady?.());
      } else {
        this.onReady();
      }
    }
  }

  private requireUnreserved() {
    if (this.batch.reserved) {
      throw new HostError('reload busy');
    }
  }

  // Observations and recovery serialize with work but may cross a reservation.
  private workerBoundary() {
    if (
      this.pumping ||
      this.cleaning ||
      this.combining ||
      this.cancellingWork
    ) {
      throw new HostError('reentrant call');
    }
  }

  private worker() {
    this.workerBoundary();
    this.requireUnreserved();
  }

  private finalizeEffects(running: Running, rollback = false) {
    const run = running.run;
    if (!run.hasOpenScopes && !run.hasParticipant) {
      return;
    }
    const records = run.records.length;
    this.cleaning = true;
    try {
      run.finalizeEffects(rollback);
    } finally {
      this.cleaning = false;
    }
    this.writeRecords(running, records);
    if (this.active?.running === running) {
      this.active.records = run.records.length;
    }
  }

  private accumulateRunCosts(s: ScriptState, run: Run) {
    s.fuelTotal += run.fuel;
    s.allocTotal += run.alloc;
  }

  private scriptCounters(name: string): Counters {
    this.workerBoundary();
    const s = this.scripts.find(s => s.name === name)!;
    const counters = {
      fuelTotal: s.fuelTotal,
      allocTotal: s.allocTotal,
      runs: s.runs,
      faults: s.faults,
      persistentState: this.persistentState(s),
      mailboxLen: s.queue.filter(q => !('run' in q)).length,
    };
    for (const { run } of this.runsOf(s)) {
      counters.fuelTotal += run.fuel;
      counters.allocTotal += run.alloc;
    }
    this.trace?.(recordLine('counters', [name], [], true));
    this.trace?.(
      recordLine(
        'counters',
        [name],
        [
          ['fuel', String(counters.fuelTotal)],
          ['alloc', String(counters.allocTotal)],
          ['runs', String(counters.runs)],
          ['faults', String(counters.faults)],
          ['state', String(counters.persistentState)],
          ['mailbox', String(counters.mailboxLen)],
        ],
      ),
    );
    return counters;
  }

  private scriptGrants(name: string): Record<string, string[]> {
    this.workerBoundary();
    return Object.fromEntries(
      [...this.scripts.find(s => s.name === name)!.grants]
        .filter(([name]) => name !== MUSICAL_CLOCK)
        .sort(([a], [b]) => compareText(a, b))
        .map(([name, grant]) => [name, [...grant.ops].sort(compareText)]),
    );
  }

  /** Worker. Compiles, checks and loads a Script, or throws LoadError. */
  load(o: LoadOptions): TsScript {
    this.worker();
    this.requireKnownEffects();
    const objects = Object.keys(o.objects ?? {});
    const owner = o.owner ? this.held(o.owner) : null;
    if (owner?.owner) {
      throw new HostError(
        'invalid value',
        `${owner.handle.value} already has an Owning Script, ${owner.owner}`,
      );
    }
    for (const object of Object.values(o.objects ?? {})) {
      this.held(object);
    }
    const grants = new Map(Object.entries(o.grants ?? {}));
    if (grants.has(MUSICAL_CLOCK)) {
      throw new HostError(
        'invalid value',
        `${MUSICAL_CLOCK} is the Group's own Grant name`,
      );
    }
    // Every Remote Send goes through the Script's one `peer` Grant (chapter 7).
    if (
      [...grants.values()].filter(g => g.capability.name === 'peer').length > 1
    ) {
      throw new HostError(
        'invalid value',
        `Script ${o.name} has more than one peer Grant`,
      );
    }
    const p = prepare(
      'script',
      o.name,
      o.source,
      this.libraryMap,
      objects,
      declarationsOf(grants),
      undefined,
      {
        ...propertyChecks(o.objects ?? {}, o.owner),
        forbidSuspension: o.forbidSuspension === true,
      },
    );
    this.trace?.(
      recordLine('load', [o.name], [['identity', p.identity]], true),
    );
    const limits = { ...defaultLimits, ...o.limits };
    const loaded = this.loadPrepared(o.name, p, limits);
    const used = o.grantsAsUsed
      ? usedOperations(p.checked.tree!, p.imports)
      : undefined;
    const kept = new Map(
      [...grants].flatMap(([name, grant]) => {
        const bound = keepOperations(
          grant,
          used?.get(name) ?? (used ? new Set() : grant.ops),
        );
        return used && bound.ops.size === 0 ? [] : [[name, bound] as const];
      }),
    );
    if (this.musicalClock) {
      kept.set(MUSICAL_CLOCK, this.musicalClock);
    }
    const handle = new TsScript(this.channel, o.name);
    if (owner) {
      owner.owner = o.name;
    }
    this.scripts.push({
      name: o.name,
      suspended: new Set(),
      unbound: new Set(),
      objects: o.objects ?? {},
      owner,
      grants: kept,
      revoked: new Set(),
      disabled: new Set(),
      forbidSuspension: o.forbidSuspension === true,
      handle,
      loaded,
      identity: p.identity,
      limits,
      queue: [],
      runs: 0,
      fuelTotal: 0,
      allocTotal: 0,
      faults: 0,
      debt: 0,
      incoming: 0,
      parked: [],
      stopped: false,
      units: [
        {
          source: o.source,
          tree: p.checked.tree!,
          imports: p.imports,
          identity: p.identity,
        },
      ],
    });
    return handle;
  }

  private loadPrepared(
    name: string,
    p: ReturnType<typeof prepare>,
    limits: Limits,
    existing?: {
      home: Loaded;
      identity: string;
      links: ReadonlyMap<string, Code>;
    },
    traced = true,
  ): Loaded {
    try {
      if (p.diagnostics) {
        throw new LoadError(p.diagnostics);
      }
      // An extension's lowering also depends on all earlier definitions and
      // variable slots, so cache it under the complete extended Script identity.
      const identity = compileKey(
        existing?.identity ?? p.identity,
        p.checked.tree!,
      );
      let unit = compiledScripts.get(identity);
      if (!unit) {
        unit = loadOrReject(name, p.ranges, () =>
          lowerTree(p.checked.tree!, {
            name,
            unit: 'script',
            existingVariables: existing?.home.variableNames,
          }),
        );
        compiledScripts.set(identity, unit);
      }
      const loaded = loadOrReject(name, p.ranges, () =>
        loadScript(
          unit,
          limits,
          new Map([...(existing?.links ?? []), ...linksOf(p.imports)]),
          existing?.home.variables,
          existing?.home,
          p.identity,
          this.functionGroup,
        ),
      );
      return loaded;
    } catch (error) {
      if (traced) {
        this.writeDiagnostics(error);
      }
      throw error;
    }
  }

  private writeDiagnostics(error: unknown) {
    if (error instanceof LoadError) {
      for (const d of error.diagnostics) {
        this.trace?.(
          recordLine(
            'diag',
            [d.unit],
            [
              ['code', JSON.stringify(d.code)],
              ['pos', `${d.line}:${d.col}`],
              ['end', `${d.endLine}:${d.endCol}`],
            ],
          ),
        );
      }
    }
  }

  private deferredReady = 0;
  private readonly batch = this.createBatchReload();

  private createBatchReload(): BatchReload {
    return new BatchReload(
      (candidates, previous) => {
        this.worker();
        this.requireKnownEffects();
        return reviewReload(
          {
            scripts: this.scripts,
            inputs: this.inputs,
            runs: this.liveRuns(),
            records: () =>
              retainedRunRecords({
                scripts: this.scripts,
                objects: this.objects,
                libraries: this.libraryMap,
                waits: this.waits,
                accountingRows: this.accounting,
              }),
            check: (s, source) => {
              const checked = this.checkReplacement(s, source, this.libraryMap);
              return {
                identity: checked.p.identity,
                stage: () => ({
                  s,
                  ...this.replacement(
                    s,
                    source,
                    'carry variables',
                    this.libraryMap,
                    [],
                    true,
                    checked,
                  ),
                }),
              };
            },
          },
          candidates,
          previous,
        );
      },
      (scripts, line) => {
        // Freeze deferred Trace text before the Host commits. Later completions
        // and cancellations enter with their own fully formatted input lines.
        const prefix =
          scripts.length && this.trace
            ? this.inputs.map(input =>
                input.traced ? [] : this.admissionLines(input),
              )
            : [];
        const releases: (() => void)[] = [];
        for (const {
          replacement: { s },
          grants,
        } of scripts) {
          for (const name of grants) {
            const release = this.grantRelease(s, name, 'reload');
            if (release) {
              releases.push(release);
            }
          }
        }
        return () => this.publishReload(scripts, line, prefix, releases);
      },
      () => this.workerBoundary(),
      () => pauseDriving(this),
      () => {
        resumeDriving(this);
        if (this.onReady) {
          for (let i = 0; i < this.deferredReady; i++) {
            queueMicrotask(this.onReady);
          }
        }
        this.deferredReady = 0;
      },
    );
  }

  preflightReload(candidates: readonly ReloadCandidate[]) {
    return this.batch.preflight(candidates);
  }
  prepareReload(plan: ReloadPlan, attemptId: string) {
    this.worker();
    return this.batch.prepare(plan, attemptId);
  }
  reloadAttempt(attemptId: string) {
    this.workerBoundary();
    return this.batch.query(attemptId);
  }
  releaseReloadAttempt(attemptId: string) {
    this.workerBoundary();
    this.batch.release(attemptId);
  }

  private tracePublication(line: string) {
    try {
      this.trace?.(line);
    } catch {
      // A sink failure cannot veto publication or skip the remaining records.
    }
  }

  // Every changed Script has zero Runs. No participant rollback, abandonment,
  // mailbox disposal or accounting flush belongs on this path.
  private publishReload(
    scripts: Publication[],
    line: string,
    prefix: string[][],
    releases: (() => void)[],
  ) {
    if (!scripts.length) {
      return;
    }
    this.cleaning = true;
    try {
      // The reservation keeps the prepared prefix in place. pushInput only
      // appends completions and cancellations with preformatted lines. Exclude
      // inputs arriving from Trace or release callbacks during publication.
      const length = this.inputs.length;
      for (let i = 0; i < length; i++) {
        const input = this.inputs[i]!;
        if (input.traced) {
          continue;
        }
        input.traced = true;
        const lines = prefix[i];
        if (lines) {
          for (const text of lines) {
            this.tracePublication(text);
          }
        } else if (typeof input.line === 'string') {
          this.tracePublication(input.line);
        }
      }
      this.tracePublication(line);
      for (const release of releases) {
        release();
      }
      for (const { replacement } of scripts) {
        this.installReplacement(replacement);
      }
      for (const { stopped } of scripts) {
        this.tracePublication(stopped);
      }
    } finally {
      this.cleaning = false;
    }
  }

  private checkReplacement(
    s: ScriptState,
    source: string,
    libraries: Map<string, Library>,
  ) {
    const grants = availableGrants(s);
    const p = prepare(
      'script',
      s.name,
      source,
      libraries,
      Object.keys(s.objects),
      declarationsOf(grants),
      undefined,
      {
        ...propertyChecks(s.objects, s.owner?.handle),
        forbidSuspension: s.forbidSuspension,
      },
    );
    return { p, grants };
  }

  private replacement(
    s: ScriptState,
    source: string,
    carry: CarryOver,
    libraries = this.libraryMap,
    extensions: readonly string[] = [],
    keepMailbox = false,
    reviewed?: ReturnType<TsGroup['checkReplacement']>,
  ) {
    const { p, grants } =
      reviewed ?? this.checkReplacement(s, source, libraries);
    const traced = !reviewed;
    const loaded = this.loadPrepared(s.name, p, s.limits, undefined, traced);
    const staged: ScriptState = {
      ...s,
      grants,
      revoked: new Set(),
      disabled: new Set(),
      unbound: new Set(),
      loaded,
      identity: p.identity,
      queue: [],
      suspended: new Set(),
      parked: [],
      units: [
        {
          source,
          tree: p.checked.tree!,
          imports: p.imports,
          identity: p.identity,
        },
      ],
    };
    for (const entry of extensions) {
      this.applyExtension(
        staged,
        entry,
        this.extension(staged, entry, libraries),
        false,
      );
    }
    if (carry === 'carry variables') {
      let variables = s.loaded.variables;
      for (const r of this.runsOf(s)) {
        if (
          !r.parked &&
          !r.resuming &&
          !r.cleanupReady &&
          !r.run.suspended &&
          !r.run.done
        ) {
          variables = r.run.segmentBase;
        }
      }
      for (const [i, name] of loaded.variableNames.entries()) {
        const old = s.loaded.variableNames.indexOf(name);
        if (old >= 0) {
          loaded.variables[i] = variables[old]!;
        }
      }
    }
    // A kept mailbox counts toward the cap with the new Script Variables.
    if (
      (carry === 'carry variables' || extensions.length > 0 || keepMailbox) &&
      loaded.variablesSize() + (keepMailbox ? this.mailboxSize(s) : 0) >
        s.limits.persistentState
    ) {
      if (traced) {
        this.trace?.(
          recordLine(
            'refused',
            [],
            [['code', JSON.stringify('state too large')]],
          ),
        );
      }
      throw new HostError('state too large');
    }
    return { loaded, units: staged.units, identity: staged.identity, grants };
  }

  /** Worker. Check and initialise before discarding any old work. */
  reload(
    name: string,
    source: string,
    carry: CarryOver,
    keepMailbox = false,
  ): Report[] {
    this.worker();
    this.requireKnownEffects();
    const s = this.scripts.find(s => s.name === name)!;
    const p = prepare('script', name, source, this.libraryMap);
    this.trace?.(
      recordLine(
        'reload',
        [name],
        [
          ['carry', carry === 'carry variables' ? 'yes' : 'no'],
          ['mailbox', keepMailbox ? 'keep' : null],
          ['source', displayText(source)],
          ['identity', p.identity],
        ],
        true,
      ),
    );
    const replacement = this.replacement(
      s,
      source,
      carry,
      this.libraryMap,
      [],
      keepMailbox,
    );
    return this.replaceScripts([{ s, ...replacement }], keepMailbox);
  }

  private extension(
    s: ScriptState,
    source: string,
    libraries = this.libraryMap,
  ) {
    const name = `${s.name}+${s.units.length}`;
    const existing: Record<string, ExistingName> = {};
    const links = new Map<string, Code>();
    for (const [i, unit] of s.units.entries()) {
      const code = s.loaded.units[i]!;
      // Earlier units use private keys, so Host-chosen Script names cannot
      // collide with the `library:name` encoding (including its dot rule).
      const key = `@${i}`;
      links.set(key, code);
      for (const [library, linked] of code.libraries) {
        links.set(library, linked);
      }
      for (const binding of unit.tree.scopes[0]!.bindings) {
        if (binding.span === null) {
          continue;
        }
        const previous = existing[binding.name];
        const current: ExistingName = {
          kind: binding.kind,
          contract: binding.contract,
          ...(binding.shape ? { shape: true } : {}),
          importedFrom:
            binding.kind === 'script variable'
              ? undefined
              : (binding.importedFrom ?? { library: key, name: binding.name }),
          maySuspend:
            binding.kind === 'handler' &&
            (binding.importedFrom
              ? code
                  .library(
                    `${binding.importedFrom.library}:${binding.importedFrom.name}`,
                  )
                  .code.clauses.get(binding.importedFrom.name)
                  ?.some(b => b.maySuspend)
              : code.clauses.get(binding.name)?.some(b => b.maySuspend)),
        };
        if (
          binding.kind === 'handler' &&
          previous &&
          previous.kind !== 'handler'
        ) {
          previous.handler = current;
        } else {
          if (previous?.kind === 'handler' && binding.kind !== 'handler') {
            current.handler = previous;
          }
          existing[binding.name] = current;
        }
      }
    }
    const p = prepare(
      'script',
      name,
      source,
      libraries,
      Object.keys(s.objects),
      declarationsOf(availableGrants(s)),
      existing,
      {
        ...propertyChecks(s.objects, s.owner?.handle),
        forbidSuspension: s.forbidSuspension,
      },
    );
    const identity = codeIdentity(
      'extension',
      s.name,
      source,
      p.imports.map(identityOf),
    );
    const diagnostics = [...(p.diagnostics ?? [])];
    if (p.checked.tree) {
      const units = [
        ...s.units.map((unit, i) => ({
          root: unit.tree.root,
          name: s.loaded.units[i]!.name,
          ranges: () => rangesOf(unit.source, unit.tree),
        })),
        { root: p.checked.tree.root, name, ranges: () => p.ranges },
      ];
      checkDecisionCalls(
        units.map(unit => ({
          root: unit.root,
          report: (code, leaf) => {
            if (
              !diagnostics.some(
                d =>
                  d.unit === unit.name &&
                  d.code === code &&
                  d.line === leaf.span.line &&
                  d.col === leaf.span.col,
              )
            ) {
              diagnostics.push({
                code,
                unit: unit.name,
                line: leaf.span.line,
                col: leaf.span.col,
                // An earlier unit's veto is positioned, and ends, in that unit.
                ...unit.ranges().of(leaf.span),
                message: code,
              });
            }
          },
        })),
      );
    }
    const extendedIdentity = sha256(`${s.identity}\nextend\n${identity}\n`);
    return {
      p: {
        ...p,
        identity,
        diagnostics: diagnostics.length ? diagnostics : null,
      },
      extendedIdentity,
      links,
      existing,
      name,
    };
  }

  private applyExtension(
    s: ScriptState,
    source: string,
    prepared = this.extension(s, source),
    checkState = true,
  ) {
    const { p, links, existing, name, extendedIdentity } = prepared;
    for (const decl of p.checked.tree ? viewSource(p.checked.tree.root) : []) {
      const names =
        decl.k === 'use'
          ? decl.imports.map(i => i.local.text)
          : decl.k === 'handler' || decl.k === 'function'
            ? [decl.name]
            : [decl.name.text];
      if (
        names.some(
          n => Object.hasOwn(existing, n) || Object.hasOwn(s.objects, n),
        )
      ) {
        this.trace?.(
          recordLine('refused', [], [['code', JSON.stringify('name reused')]]),
        );
        throw new HostError('name reused');
      }
    }
    const extension = this.loadPrepared(name, p, s.limits, {
      home: s.loaded,
      links,
      identity: extendedIdentity,
    });
    const state =
      this.persistentState(s) -
      s.loaded.variablesSize() +
      extension.variablesSize();
    if (checkState && state > s.limits.persistentState) {
      this.trace?.(
        recordLine(
          'refused',
          [],
          [['code', JSON.stringify('state too large')]],
        ),
      );
      throw new HostError('state too large');
    }
    const added = extension.variables.slice(s.loaded.variables.length);
    for (const r of this.runsOf(s)) {
      if (!baseLengths.has(r.run.segmentBase)) {
        baseLengths.set(r.run.segmentBase, r.run.segmentBase.length);
      }
      r.run.segmentBase.push(...added);
    }
    s.loaded.attach(extension);
    s.identity = extendedIdentity;
    s.units.push({
      source,
      tree: p.checked.tree!,
      imports: p.imports,
      identity: p.identity,
    });
  }

  /** Worker. Existing code units and Runs remain untouched. */
  extend(name: string, source: string): void {
    this.worker();
    this.requireKnownEffects();
    const s = this.scripts.find(s => s.name === name)!;
    const p = this.extension(s, source);
    this.trace?.(
      recordLine(
        'extend',
        [name],
        [
          ['source', displayText(source)],
          ['identity', p.extendedIdentity],
        ],
        true,
      ),
    );
    this.applyExtension(s, source, p);
  }

  private installReplacement({
    s,
    loaded,
    units,
    identity,
    grants,
  }: Replacement) {
    s.loaded.live = false;
    s.loaded = loaded;
    s.identity = identity;
    s.units = units;
    s.grants = grants;
    s.revoked.clear();
    s.unbound.clear();
    s.stopped = false;
    delete s.stopReason;
  }

  private replaceScripts(
    replacements: Replacement[],
    keepMailbox = false,
  ): Report[] {
    const previous = this.drainReports;
    const reports: Report[] = [];
    this.drainReports = reports;
    try {
      // A Library replacement can reload several Scripts. Finish all external
      // cleanup before releasing any Grants or publishing a Reload's Stop:
      // a later failed rollback stops the whole Group with the old code.
      for (const { s } of replacements) {
        for (const running of this.runsOf(s)) {
          this.finalizeEffects(running, true);
          if (running.run.effectStateUnknown) {
            this.stopUnknownEffects();
            return reports;
          }
        }
      }
      for (const { s } of replacements) {
        if (s.stopped) {
          this.releaseGrants(s, 'reload');
        } else {
          this.stopState(s, 'reload', keepMailbox, 'reload');
        }
      }
      // Cleanup has already happened. Return its reports even if it stopped
      // the Group; publishing replacement code would hide the failed effects.
      if (this.effectStateUnknown) {
        return reports;
      }
      for (const replacement of replacements) {
        this.installReplacement(replacement);
      }
    } finally {
      this.flushAccounting(reports);
      this.drainReports = previous;
    }
    return reports;
  }

  /**
   * Worker, Host Input. Adds a compiled Library, whose imports the Group must
   * already hold, under a name it doesn't hold yet.
   */
  addLibrary(l: Library): void {
    this.worker();
    this.trace?.(
      recordLine('add-library', [l.name], [['identity', identityOf(l)]], true),
    );
    const refuse = (code: HostErrorCode, message: string): never => {
      this.trace?.(recordLine('refused', [], [['code', JSON.stringify(code)]]));
      throw new HostError(code, message);
    };
    if (stdlibNames.has(l.name)) {
      refuse('reserved name', `${l.name} is a stdlib Library's name`);
    }
    if (this.libraryMap.has(l.name)) {
      refuse('name reused', `The Group already holds a Library ${l.name}`);
    }
    // The stdlib Libraries are always there.
    for (const i of l.imports.filter(i => !stdlibNames.has(i.name))) {
      const held = this.libraryMap.get(i.name);
      if (!held || identityOf(held) !== identityOf(i)) {
        refuse(
          'library mismatch',
          `The Group doesn't hold the ${i.name} that ${l.name} imports`,
        );
      }
    }
    this.libraryMap.set(l.name, l);
  }

  /** Worker. Prepare every dependent before changing the Group. */
  replaceLibrary(
    l: Library,
    carry: CarryOver,
    o?: { keepMailbox?: boolean },
  ): Report[] {
    const keepMailbox = !!o?.keepMailbox;
    this.worker();
    this.requireKnownEffects();
    this.trace?.(
      recordLine(
        'replace-library',
        [l.name],
        [
          ['carry', carry === 'carry variables' ? 'yes' : 'no'],
          ['mailbox', keepMailbox ? 'keep' : null],
          ['source', displayText(l.source)],
          ['identity', identityOf(l)],
        ],
        true,
      ),
    );
    const refuse = (code: HostErrorCode): never => {
      this.trace?.(recordLine('refused', [], [['code', JSON.stringify(code)]]));
      throw new HostError(code);
    };
    if (stdlibNames.has(l.name)) {
      refuse('reserved name');
    }
    if (!this.libraryMap.has(l.name)) {
      refuse('library mismatch');
    }
    for (const imported of l.imports.filter(i => !stdlibNames.has(i.name))) {
      const held = this.libraryMap.get(imported.name);
      if (!held || identityOf(held) !== identityOf(imported)) {
        refuse('library mismatch');
      }
    }
    let libraries: Map<string, Library>;
    try {
      libraries = replacementLibraries(this.libraryMap, l);
    } catch (error) {
      this.writeDiagnostics(error);
      throw error;
    }
    const affected = new Set(
      [...libraries]
        .filter(([name, library]) => library !== this.libraryMap.get(name))
        .map(([name]) => name),
    );
    affected.add(l.name);
    const replacements = this.scripts
      .filter(s => s.units.some(u => u.imports.some(i => affected.has(i.name))))
      .map(s => ({
        s,
        ...this.replacement(
          s,
          s.units[0]!.source,
          carry,
          libraries,
          s.units.slice(1).map(u => u.source),
          keepMailbox,
        ),
      }));
    this.discardReason = 'library replacement';
    let reports: Report[];
    try {
      reports = this.replaceScripts(replacements, keepMailbox);
    } finally {
      this.discardReason = 'stop';
    }
    if (this.effectStateUnknown) {
      return reports;
    }
    this.libraryMap.clear();
    for (const [name, library] of libraries) {
      this.libraryMap.set(name, library);
    }
    return reports;
  }

  // What a Run of the Script reaches outside it through (machine.ts).
  private hostFor(s: ScriptState, run: Run, delivery: string | null): RunHost {
    const group = this;
    return {
      ...(delivery ? { delivery } : {}),
      issue: (id, metered = false) => {
        const { runId, n } = parseCallId(id)!;
        const ranges = this.issued.get(runId) ?? [];
        const last = ranges.at(-1);
        if (last && last[1] + 1 === n && last[2] === metered) {
          last[1] = n;
        } else {
          ranges.push([n, n, metered]);
        }
        this.issued.set(runId, ranges);
      },
      requestCharge: (id, fuel) => this.requestCharge(id, fuel),
      waitOrder: () => ++this.waitOrder,
      timerOrder: () => this.waits.reserve(),
      drawRandom: n => this.drawRandom(n),
      holdsObject: v => this.holdsObject(v),
      crossing: () => {
        const active = this.active!;
        this.writeRecords(active.running, active.records);
        active.records = run.records.length;
        const cancelling = run.cancelling;
        this.landUrgentInputs();
        return (
          s.stopped ||
          (!cancelling && run.cancelling) ||
          !!this.active?.running.rewound
        );
      },
      group,
      disableGrant: name => {
        s.disabled.add(name);
        const running = this.findRun(s, r => r.run === run);
        if (running) {
          this.writeRecords(running, 0);
        }
      },
      isDisabled: name => s.disabled.has(name),
      grants: s.grants,
      isUnbound: name => s.unbound.has(name),
      isRevoked: name => s.revoked.has(name),
      get now() {
        return group.lastClock ?? 0n;
      },
      get me() {
        return s.owner?.handle.value ?? nothing;
      },
      object: name =>
        Object.hasOwn(s.objects, name) ? s.objects[name]!.value : undefined,
      isScript: name => this.scripts.some(other => other.name === name),
      expose: tree => this.session?.values(tree),
      callValue: (fn, args, reply) => {
        const receiver = this.scripts.find(
          other => other.name === fn.homeScript(),
        )!;
        this.enqueue(receiver, receiver.name, {
          fn,
          args,
          reply,
          from: reply,
          id: null,
          at: null,
          target: null,
          message: '',
          limits: {},
          request: null,
        });
        return receiver.name;
      },
      send: (to, message, args, reply) => {
        // A Script, or the nearest Owning Script of an object (chapter 5).
        const r =
          typeof to === 'string'
            ? (() => {
                const named = this.scripts.find(other => other.name === to)!;
                return { s: named, at: named.owner };
              })()
            : this.route(to);
        if (!r) {
          this.unhandledSend(message, args, to as ObjectState);
          return null;
        }
        this.enqueue(r.s, to, {
          id: null,
          from: reply ?? run.id,
          at: r.at,
          target: typeof to === 'string' ? r.at : to,
          ...(typeof to === 'string'
            ? {}
            : { path: { after: false, from: to } }),
          message,
          args,
          limits: {},
          reply,
          request: null,
        });
        return r.s.name;
      },
      // A Command Call with no Handler climbs from its Script's owner.
      sendUp: (message, args, reply) => {
        const r = this.route(s.owner?.parent ?? null);
        if (!r) {
          this.unhandledSend(message, args, s.owner);
          return null;
        }
        this.enqueue(r.s, r.s.name, {
          id: null,
          from: reply ?? run.id,
          at: r.at,
          target: s.owner,
          path: { after: true, from: s.owner! },
          message,
          args,
          limits: {},
          reply,
          request: null,
        });
        return r.s.name;
      },
      answer: (id, value, fuel) => {
        const line = recordLine(
          'answer',
          [id],
          [
            ['value', traceValue(value)],
            ['fuel', fuel ? String(fuel) : null],
          ],
          true,
        );
        this.checkFunctionGroups([value], line);
        this.queueInput({ line, action: { k: 'answer', id, value, fuel } });
      },
      fail: (id, error, detail) => {
        const value = failMap(error);
        const line = recordLine(
          'fail',
          [id],
          [['error', traceValue(value)]],
          true,
        );
        this.checkFunctionGroups([value], line);
        this.queueInput({ line, action: { k: 'fail', id, error, detail } });
      },
    };
  }

  // A message a Script sent, into its receiver's mailbox, unless it is full.
  private enqueue(
    receiver: ScriptState,
    to: string | ObjectState,
    delivery: Delivery,
  ) {
    const waiting = receiver.queue.filter(item => !('run' in item)).length;
    if (waiting + receiver.incoming >= receiver.limits.mailboxDepth) {
      throw new OpScriptError(
        'mailbox full',
        [['to', typeof to === 'string' ? text(to) : to.handle.value]],
        true,
      );
    }
    this.ancestry(delivery);
    receiver.queue.push(delivery);
  }

  private fireTimer(timer: Timer) {
    const action = timer.action;
    switch (action.k) {
      case 'wake':
        this.ready(action.s, action.running, { k: 'wake' });
        break;
      case 'event':
        this.waits.endWaiter(action.s, action.waiter);
        this.ready(action.s, action.waiter.running, {
          k: 'event-timeout',
          branch: action.branch,
        });
        break;
      case 'call':
        abandon(action.abort, 'timeout');
        this.settleReply(action.id, {
          k: 'timeout',
          after: action.ms,
          ...(action.deadline ? { deadline: action.deadline } : {}),
        });
        break;
      case 'deadline': {
        // What the Run waits on is abandoned, a Join's pending members in
        // start order (ADR 0073).
        if (action.waiter) {
          this.waits.endWaiter(action.s, action.waiter);
        }
        // The Wait table goes away now. Preserve each prior answer, including
        // its Fuel, for a save before the Run raises the timeout (#2673).
        if (action.join) {
          for (const member of action.join.members) {
            const answer = action.join.answers.get(member.id);
            if (answer) {
              member.reply = answer;
            }
          }
        }
        const cut = this.waits.cut(action.join?.members ?? [], 'timeout');
        this.ready(action.s, action.running, {
          k: 'deadline',
          after: action.after,
          abandon: cut.map(m => m.id),
        });
        break;
      }
    }
  }

  // A suspended Run made ready: it joins the back of its Script's queue.
  private ready(s: ScriptState, running: Running, r: Resumption) {
    s.suspended.delete(running);
    const last = lastWaits.get(running);
    if (last?.waiting) {
      lastWaits.set(running, {
        ...last,
        waited: last.waiting,
        waiting: undefined,
      });
    }
    running.run.wake(r);
    running.resuming = true;
    s.queue.push(running);
  }

  // A call's answer or failure, or a reply; one no longer pending is noted.
  private settleReply(id: string, r: Resumption, preEnd = false) {
    const settled = this.waits.settle(id, r, () => this.holders(), preEnd);
    if ('abandoned' in settled && settled.abandoned) {
      this.trace?.(recordLine('abandon', [settled.abandoned], []));
    }
    if (settled.k === 'ready') {
      this.ready(settled.s, settled.running, settled.r);
    } else if (settled.k === 'late' && (r.k === 'answer' || r.k === 'fail')) {
      this.trace?.(recordLine('note', [id], [['kind', 'late-answer']]));
    }
  }

  // A message being dispatched resumes every pending `wait for` of its
  // Script that it matches, in the order the waits began (chapter 5).
  private observe(s: ScriptState, delivery: Delivery) {
    const from = delivery.from?.split('/')[0] ?? null;
    let fuel = 0;
    for (const waiter of this.waits.waitersOf(s)) {
      if (this.blocked(s, waiter.running.delivery)) {
        continue;
      }
      const before = waiter.running.run.fuel;
      const records = waiter.running.run.records.length;
      const fired = waiter.running.run.matchEvent(
        delivery.message,
        delivery.args,
        from,
        (delivery.target ?? s.owner)?.handle.value ?? nothing,
      );
      fuel += waiter.running.run.fuel - before;
      this.writeRecords(waiter.running, records);
      if (fired) {
        this.waits.endWaiter(s, waiter);
        // A test that couldn't cover its charge doesn't take a Decision.
        if (fired.k === 'event') {
          this.seal(delivery, { verdict: 'allowed' });
        }
        this.ready(s, waiter.running, fired);
      }
    }
    return fuel;
  }

  // A Run that suspended: wait on its timer, its answer or its reply.
  private suspended(s: ScriptState, running: Running, sus: Suspension) {
    s.suspended.add(running);
    markRest(running, running.run);
    const now = this.lastClock!;
    const deadline = this.suspendedWait(s, running, sus, now);
    this.markWait(running, sus, now);
    return deadline;
  }

  /**
   * What a save keeps of a Run's wait: its order among waits, its Suspension
   * Point and, once the wait settles, what it waited on.
   */
  private markWait(running: Running, sus: Suspension, now: bigint) {
    const last = lastWaits.get(running);
    const suspendedAt = suspendReason(sus);
    const block = sus.deadline;
    if (sus.k === 'join') {
      // Only a Timeout Block's deadline makes a Join's own wait.
      if (block) {
        waitOrders.set(running, ++this.waitOrder);
      }
      lastWaits.set(running, {
        ...last,
        suspendedAt,
        waiting: block
          ? {
              id: '',
              block: true,
              grant: '',
              operation: '',
              declared: false,
              after: microsOf(block.after),
            }
          : undefined,
      });
      return;
    }
    waitOrders.set(running, ++this.waitOrder);
    const own =
      sus.k === 'ask'
        ? sus.ms === null
          ? null
          : BigInt(sus.ms) * 1000n
        : sus.k === 'send' || sus.k === 'call-value'
          ? BigInt(running.run.limits.maxWaitMs) * 1000n
          : null;
    const bounded =
      !!block &&
      (sus.k === 'wait'
        ? block.at <= now + sus.us
        : sus.k === 'wait-for'
          ? true
          : own !== null && block.at <= now + own);
    const [grant, operation] =
      sus.k === 'ask' ? sus.call.opName.split('.') : ['', ''];
    lastWaits.set(running, {
      ...last,
      suspendedAt,
      waiting: {
        id:
          sus.k === 'ask'
            ? sus.call.id
            : sus.k === 'send' || sus.k === 'call-value'
              ? sus.id
              : '',
        block: bounded,
        ...(sus.k === 'ask' ? { call: sus.call } : {}),
        grant: grant!,
        operation: operation!,
        declared: sus.k === 'ask',
        after: bounded ? microsOf(block!.after) : (own ?? 0n),
      },
    });
  }

  private suspendedWait(
    s: ScriptState,
    running: Running,
    sus: Suspension,
    now: bigint,
  ) {
    // A Timeout Block's deadline wins over the wait's own when it is no
    // later, and then is the wait's only timer (ADR 0073).
    const block = sus.deadline;
    const ends = (own: bigint | null) =>
      !!block && (own === null || block.at <= own);
    const deadline = (extra: Partial<TimerAction> = {}) =>
      ({
        k: 'deadline',
        s,
        running,
        after: block!.after,
        ...extra,
      }) as TimerAction;
    if (sus.k === 'wait') {
      if (ends(now + sus.us)) {
        return this.waits.timer(block!.at, deadline(), running).deadline;
      }
      return this.waits.timer(now + sus.us, { k: 'wake', s, running }, running)
        .deadline;
    }
    if (sus.k === 'wait-for') {
      // A timeout, and each `after` branch, is a timer; the first to fire
      // ends the wait, as a matching message does.
      const waiter: Waiter = { running, timers: [] };
      const own = [
        ...(sus.timeout === null ? [] : [sus.timeout]),
        ...sus.afters.map(after => after.us),
      ].reduce<bigint | null>(
        (min, ns) => (min === null || now + ns < min ? now + ns : min),
        null,
      );
      if (ends(own)) {
        waiter.timers.push(
          this.waits.timer(block!.at, deadline({ waiter }), running),
        );
        this.waits.addWaiter(s, waiter);
        return block!.at;
      }
      const fire = (branch: number): TimerAction => ({
        k: 'event',
        s,
        waiter,
        branch,
      });
      if (sus.timeout !== null) {
        waiter.timers.push(
          this.waits.timer(now + sus.timeout, fire(0), running),
        );
      }
      for (const after of sus.afters) {
        waiter.timers.push(
          this.waits.timer(now + after.us, fire(after.branch), running),
        );
      }
      this.waits.addWaiter(s, waiter);
      return waiter.timers.reduce<bigint | null>(
        (min, t) => (min === null || t.deadline < min ? t.deadline : min),
        null,
      );
    }
    if (sus.k === 'join') {
      // Each member waits on its own `maxPending` or `MaxWait`.
      const join: JoinWait = {
        members: sus.members,
        mode: sus.mode,
        answers: new Map<string, Resumption>(),
      };
      // A member's wait took its place when the member started, perhaps in
      // an earlier Pump that preempted the Join (#1752). Of equal deadlines,
      // the block's wins over its members' (chapter 5, Timeout Blocks).
      const orders = sus.members.map(m => m.order ?? this.waits.reserve());
      if (block) {
        join.deadline = this.waits.timer(
          block.at,
          deadline({ join }),
          running,
          Math.min(this.waits.reserve(), ...orders) - 0.5,
        );
      }
      sus.members.forEach((m, i) => {
        const timer = this.waits.timer(
          m.at,
          memberTimerAction(m),
          running,
          orders[i],
        );
        this.waits.add(m.id, s, running, timer, join);
      });
      // A sibling's failure may already have cut a retained reply's member.
      for (const { id, reply } of running.run.takeJoinReplies()) {
        if (this.waits.has(id)) {
          this.settleReply(id, reply, true);
        }
      }
      return block ? block.at : null;
    }
    const id = sus.k === 'ask' ? sus.call.id : sus.id;
    const ms = sus.k === 'ask' ? sus.ms : running.run.limits.maxWaitMs;
    const own = ms === null ? null : now + BigInt(ms) * 1000n;
    const bounded = ends(own);
    if (own === null && !bounded) {
      // The musical clock's call: only its answer, a failure or an
      // abandonment ends it (chapter 5, `wait` in Musical Units).
      this.waits.add(id, s, running);
      return null;
    }
    const timer = this.waits.timer(
      bounded ? block!.at : own!,
      {
        k: 'call',
        id,
        ms: ms ?? 0,
        ...(sus.k === 'ask' ? { abort: sus.abort } : {}),
        ...(bounded ? { deadline: block!.after } : {}),
      },
      running,
    );
    this.waits.add(id, s, running, timer);
    // A call's own deadline is shown only inside a Timeout Block.
    return block ? timer.deadline : null;
  }

  private checkFunctionGroups(values: readonly Value[], line?: string) {
    if (!functionsBelongTo(values, this.functionGroup)) {
      if (line) {
        this.recordRefusal(line, 'wrong group');
      }
      throw new HostError('wrong group');
    }
  }

  /** A queued Delivery: its id now, its line and its mailbox entry at the next Pump. */
  private queueDelivery(
    record: 'deliver' | 'request' | 'decide' | 'call-value',
    to: string | ObjectState,
    m: Message,
    request: Delivery['request'],
    ballot?: Ballot,
    fn?: Value,
  ): Delivery {
    this.requireUnreserved();
    const notify = !this.combinedAdmission;
    this.combinedAdmission = false;
    requireArgs(
      m.args ?? [],
      fn ? 'call' : `${record}('${m.name}')`,
      fn ? undefined : m.name,
    );
    m = copyMessage(m);
    const named = typeof to === 'string';
    const toText = () => (named ? to : traceValue(to.handle.value));
    // The Script it routes to at the call, whose mailbox depth it counts
    // against: a Script, or an object's nearest Owning Script.
    const state = named
      ? this.scripts.find(s => s.name === to)
      : this.route(to)?.s;
    if (named && !state) {
      throw new HostError('invalid value', `No Script ${to} in the Group`);
    }
    // A Host Input refused at the call is written, with no ids, then `refused`.
    const refuse = (code: string, error: Error): never => {
      this.recordRefusal(
        this.deliveryLine(record, null, toText(), m, fn),
        code,
      );
      throw error;
    };
    if (!named && to.retired) {
      refuse(
        'target retired',
        new HostError('target retired', `${toText()} is retired`),
      );
    }
    if (!fn && !validMessageSelector(m.name, m.args?.length ?? 0)) {
      refuse(
        'invalid value',
        new HostError(
          'invalid value',
          'Malformed message Selector or argument count',
        ),
      );
    }
    try {
      this.checkFunctionGroups(m.args ?? []);
    } catch (error) {
      if (!(error instanceof HostError)) {
        throw error;
      }
      refuse(error.code, error);
    }
    for (const [name, value] of Object.entries(m.limits ?? {})) {
      const limit = (state?.limits ?? defaultLimits)[name as LimitName];
      if (!validOverride(name, value, limit)) {
        refuse(
          'invalid value',
          new HostError(
            'invalid value',
            `A limit override may only tighten ${name}`,
          ),
        );
      }
    }
    if (state) {
      const waiting =
        state.queue.filter(item => !('run' in item)).length + state.incoming;
      if (waiting >= state.limits.mailboxDepth) {
        refuse('mailbox full', new MailboxFull());
      }
    }
    const delivery: Delivery = {
      ...(ballot ? { ballot } : {}),
      ...(fn ? { fn } : {}),
      id: `d${++this.deliveries}`,
      from: null,
      at: named ? state!.owner : null,
      target: named ? state!.owner : to,
      ...(named ? {} : { path: { after: false, from: to } }),
      reply: null,
      message: m.name,
      args: m.args ?? [],
      limits: m.limits ?? {},
      request,
    };
    if (state) {
      state.incoming++;
    }
    this.ancestry(delivery);
    this.queueInput(
      {
        line: () => this.deliveryLine(record, delivery.id, toText(), m, fn),
        action: { k: 'delivery', to, state: state ?? null, delivery },
      },
      notify,
    );
    return delivery;
  }

  /** Queued. Asks the object's Message Path for a Verdict. */
  decide(to: HostObject, m: Message, o?: CancellationOptions): Deciding {
    return this.queueDecision(this.held(to), m, o);
  }

  private queueDecision(
    to: string | ObjectState,
    m: Message,
    o?: CancellationOptions,
  ): Deciding {
    let resolve!: Decision['resolve'];
    let reject!: NonNullable<Decision['reject']>;
    const decided = new Promise<Decided>((settle, fail) => {
      resolve = settle;
      reject = fail;
    });
    decided.catch(() => {});
    const decision: Decision = {
      id: '',
      broadcast: false,
      ballots: [],
      reject,
      resolve,
    };
    const ballot: Ballot = { decision };
    decision.ballots.push(ballot);
    const delivery = this.queueDelivery('decide', to, m, null, ballot);
    decision.id = delivery.id!;
    ballot.delivery = delivery.id!;
    this.watchCancellation(delivery, o?.signal);
    return { id: decision.id, decided };
  }

  /** Queued. Takes recipients at drain, then waits for every Verdict. */
  decideBroadcast(m: Message, o?: CancellationOptions): Deciding {
    let resolve!: Decision['resolve'];
    const decided = new Promise<Decided>(settle => {
      resolve = settle;
    });
    const decision: Decision = {
      id: `b${this.broadcasts + 1}`,
      broadcast: true,
      ballots: [],
      resolve,
    };
    this.queueBroadcast(m, decision.id, decision);
    this.broadcasts++;
    if (o?.signal) {
      const cancel = () => {
        if (!decision.settled) {
          this.cancelDelivery(decision.id);
        }
      };
      o.signal.addEventListener('abort', cancel, { once: true });
      decision.unsubscribe = () =>
        o.signal!.removeEventListener('abort', cancel);
      if (o.signal.aborted) {
        cancel();
      }
    }
    return { id: decision.id, decided };
  }

  /** Queued. Delivers to recipients taken in load order at drain. */
  broadcast(m: Message): string {
    const id = `b${this.broadcasts + 1}`;
    this.queueBroadcast(m, id);
    this.broadcasts++;
    return id;
  }

  private queueBroadcast(m: Message, id: string, decision?: Decision) {
    this.requireUnreserved();
    const record = decision ? 'decide-broadcast' : 'broadcast';
    requireArgs(m.args ?? [], `broadcast('${m.name}')`, m.name);
    if (!validMessageSelector(m.name, m.args?.length ?? 0)) {
      this.recordRefusal(
        recordLine(record, [], messageFields(m), true),
        'invalid value',
      );
      throw new HostError(
        'invalid value',
        'Malformed message Selector or argument count',
      );
    }
    this.checkFunctionGroups(
      m.args ?? [],
      recordLine(record, [], messageFields(m), true),
    );
    for (const [name, value] of Object.entries(m.limits ?? {})) {
      if (!validOverride(name, value, defaultLimits[name as LimitName])) {
        this.recordRefusal(
          recordLine(record, [], messageFields(m), true),
          'invalid value',
        );
        throw new HostError(
          'invalid value',
          `A Broadcast override may only tighten ${name}`,
        );
      }
    }
    const action: Extract<InputAction, { k: 'broadcast' }> = {
      k: 'broadcast',
      m: copyMessage(m),
      id,
      decision,
    };
    this.queueInput({ action, line: () => this.broadcastLine(action) });
  }

  private broadcastLine(
    action: Extract<InputAction, { k: 'broadcast' }>,
  ): string {
    const { m, id, decision } = action;
    const record = decision ? 'decide-broadcast' : 'broadcast';
    requireArgs(m.args ?? [], `broadcast('${m.name}')`, m.name);
    action.recipients = this.scripts
      .filter(
        s =>
          !s.stopped &&
          (s.loaded.clauses.has(m.name) ||
            this.waits
              .waitersOf(s)
              .some(
                w =>
                  w.running.run.suspended?.k === 'wait-for' &&
                  w.running.run.suspended.whens.some(b => b.message === m.name),
              )),
      )
      .map(s => {
        const ballot: Ballot | undefined = decision ? { decision } : undefined;
        if (ballot) {
          decision!.ballots.push(ballot);
        }
        const deliveryId = `d${++this.deliveries}`;
        this.accounting.broadcasts.set(deliveryId, id);
        if (ballot) {
          ballot.delivery = deliveryId;
        }
        return {
          s,
          delivery: {
            ballot,
            broadcast: id,
            id: deliveryId,
            from: null,
            at: s.owner,
            target: null,
            reply: null,
            request: null,
            message: m.name,
            args: m.args ?? [],
            limits: Object.fromEntries(
              Object.entries(m.limits ?? {}).map(([name, value]) => [
                name,
                Math.min(value!, s.limits[name as LimitName]),
              ]),
            ),
          },
        };
      });
    for (const recipient of action.recipients) {
      this.ancestry(recipient.delivery);
    }
    return recordLine(
      record,
      [id],
      [
        ...messageFields(m),
        [
          'recipients',
          idList(action.recipients.map(r => `${r.s.name}:${r.delivery.id}`)),
        ],
      ],
      true,
    );
  }

  private seal(delivery: Delivery, result: NonNullable<Ballot['result']>) {
    const ballot = delivery.ballot;
    if (!ballot || ballot.result) {
      return;
    }
    ballot.result = result;
    delivery.unsubscribe?.();
    if (ballot.decision.ballots.every(b => b.result)) {
      this.reportDecision(ballot.decision);
    }
  }

  private reportDecision(decision: Decision) {
    decision.settled = true;
    decision.unsubscribe?.();
    const vetoes = decision.ballots.flatMap(b =>
      b.result?.veto ? [b.result.veto] : [],
    );
    const undecided = decision.ballots.flatMap(b =>
      b.result?.undecided ? [b.result.undecided] : [],
    );
    const result: Decided = {
      ...(decision.broadcast
        ? { broadcast: decision.id }
        : { delivery: decision.id }),
      verdict: vetoes.length
        ? 'vetoed'
        : undecided.length
          ? 'undecided'
          : decision.discarded
            ? 'undecided'
            : 'allowed',
      vetoes,
      undecided,
    };
    this.trace?.(
      recordLine(
        'decided',
        [decision.id],
        [
          ['verdict', result.verdict],
          [
            'vetoes',
            vetoes.length
              ? traceValue(
                  listValues(
                    vetoes.map(v =>
                      map([
                        ['script', text(v.script)],
                        ['run', text(v.run)],
                        ['reason', v.reason],
                      ]),
                    ),
                  ),
                )
              : null,
          ],
          [
            'undecided',
            undecided.length
              ? traceValue(
                  listValues(
                    undecided.map(v =>
                      map([
                        ['script', text(v.script)],
                        ...(v.run
                          ? [['run', text(v.run)] as [string, Value]]
                          : []),
                        ['outcome', text(v.outcome)],
                      ]),
                    ),
                  ),
                )
              : null,
          ],
        ],
      ),
    );
    this.drainReports.push({ kind: 'decided', ...result });
    decision.resolve?.(result);
  }

  /** Queued. Routes to the object's nearest Owning Script; returns the delivery id. */
  deliver(to: HostObject, m: Message): string {
    return this.queueDelivery('deliver', this.held(to), m, null).id!;
  }
  /** Queued. As `deliver`, and settles when a Pump ends the Run. */
  request(to: HostObject, m: Message, o?: CancellationOptions): Requested {
    let settle!: Delivery['request'];
    const result = new Promise<Value>((resolve, reject) => {
      settle = { resolve, reject };
    });
    result.catch(() => {});
    const delivery = this.queueDelivery('request', this.held(to), m, settle);
    this.watchCancellation(delivery, o?.signal);
    return { id: delivery.id!, result };
  }

  /** Worker. Admit once, then Pump once; a Pump refusal retains the Request. */
  requestPump(
    to: HostObject,
    m: Message,
    now: bigint,
    o?: PumpOptions & CancellationOptions,
  ): PumpedRequest {
    return this.combine(() => this.request(to, m, o), now, o);
  }

  /** Worker. A Function Call and one Pump, with ordinary Call options. */
  callPump(
    fn: Value,
    args: Value[],
    now: bigint,
    o?: PumpOptions & CancellationOptions & { limits?: LimitOverride },
  ): PumpedRequest {
    return this.combine(() => this.call(fn, args, o), now, o);
  }

  private combine(
    admit: () => Requested,
    now: bigint,
    o?: PumpOptions,
  ): PumpedRequest {
    let requested: Requested;
    try {
      this.worker();
    } catch (error) {
      return { admitted: false, error };
    }
    this.combining = true;
    this.combinedAdmission = true;
    let refused = false;
    try {
      try {
        requested = admit();
      } catch (error) {
        return { admitted: false, error };
      }
      this.combinedAdmission = false;
      try {
        return {
          admitted: true,
          requested,
          pump: { ok: true, result: this.pumpWorker(now, o ?? {}) },
        };
      } catch (error) {
        refused = true;
        return { admitted: true, requested, pump: { ok: false, error } };
      }
    } finally {
      this.combining = false;
      this.combinedAdmission = false;
      if (refused && this.onReady) {
        queueMicrotask(this.onReady);
      }
    }
  }

  /** Queued. Calls a Function Value as a Request to its Home Script. */
  call(
    fn: Value,
    args: Value[],
    o?: CancellationOptions & { limits?: LimitOverride },
  ): Requested {
    this.requireUnreserved();
    requireValue(fn);
    requireArgs(args, 'call');
    const ref = fn.asFunction();
    if (!ref || ref.group !== this.functionGroup) {
      const code = ref ? 'wrong group' : 'invalid value';
      this.recordRefusal(
        recordLine(
          'call-value',
          [],
          [
            ['fn', traceValue(fn)],
            ['args', traceValue(listValues(args))],
          ],
          true,
        ),
        code,
      );
      throw new HostError(code);
    }
    let settle!: Delivery['request'];
    const result = new Promise<Value>((resolve, reject) => {
      settle = { resolve, reject };
    });
    result.catch(() => {});
    const delivery = this.queueDelivery(
      'call-value',
      ref.home,
      { name: '', args, limits: o?.limits },
      settle,
      undefined,
      fn,
    );
    this.watchCancellation(delivery, o?.signal);
    return { id: delivery.id!, result };
  }

  /** Makes a handle for a Host-owned thing, the first time it crosses in. */
  object<N>(
    kind: ObjectKind<N>,
    id: string,
    native: N,
    o?: { parent?: HostObject },
  ): HostObject<N> {
    this.requireUnreserved();
    const key = `${kind.name}\u0000${id}`;
    if (this.objects.has(key)) {
      throw new HostError(
        'duplicate object id',
        `The Group already has a ${kind.name} ${id}`,
      );
    }
    // A parent given at creation takes effect at once: a new object has
    // nothing queued for it to overtake (ADR 0152).
    const up = o?.parent ? this.held(o.parent) : null;
    if (up?.disposed) {
      throw new HostError('invalid value', `${up.handle.value} is disposed`);
    }
    const state = makeObject(kind, id, native);
    state.parent = up;
    this.objects.set(key, state);
    if (up && this.trace) {
      const line = recordLine(
        'object',
        [],
        [
          ['object', traceValue(state.handle.value)],
          ['parent', traceValue(up.handle.value)],
        ],
      );
      // Inside a Pump it follows the crossing's record, as an input made
      // there does.
      if (this.pumping) {
        this.pushInput({ line, urgent: true, action: { k: 'record' } });
      } else {
        this.trace(line);
      }
    }
    return state.handle as HostObject<N>;
  }

  /** The handle with this Object Kind name and id, disposed or not, such as one Restore made. */
  objectById(kind: string, id: string): HostObject | undefined {
    return this.objects.get(`${kind}\u0000${id}`)?.handle;
  }

  /** Whether an object value is one of this Group's handles. */
  private holdsObject(v: Value): boolean {
    const state = stateOf(v);
    return (
      !!state &&
      this.objects.get(`${state.handle.kind.name}\u0000${state.handle.id}`) ===
        state
    );
  }

  // The Group's state of a handle, which must be one of its own.
  private held(o: HostObject): ObjectState {
    const state = stateOf(o.value);
    if (!state || this.objects.get(`${o.kind.name}\u0000${o.id}`) !== state) {
      throw new HostError('wrong group', `${o.value} isn't this Group's`);
    }
    return state;
  }

  private parentError(
    child: ObjectState,
    up: ObjectState | null,
  ): HostErrorCode | undefined {
    if (child.disposed) {
      return 'invalid value';
    }
    for (let x = up; x; x = x.parent) {
      if (x === child) {
        return 'parent cycle';
      }
    }
    return undefined;
  }

  /** Queued. Refuses cycles and disposed children at admission and again at drain. */
  setParent(o: HostObject, parent: HostObject | undefined): void {
    this.requireUnreserved();
    const child = this.held(o);
    const up = parent ? this.held(parent) : null;
    const line = recordLine(
      'set-parent',
      [],
      [
        ['object', traceValue(child.handle.value)],
        ['parent', up ? traceValue(up.handle.value) : 'nothing'],
      ],
      true,
    );
    const code = this.parentError(child, up);
    if (code) {
      this.recordRefusal(line, code);
      throw new HostError(code, 'invalid parent relationship');
    }
    this.queueInput({
      line,
      action: { k: 'set-parent', child, up },
    });
  }

  /** Queued. Disposes an object: it stays a value, and sends to it raise `object gone`. */
  dispose(o: HostObject): void {
    this.requireUnreserved();
    const state = this.held(o);
    this.queueInput({
      line: recordLine(
        'dispose',
        [],
        [['object', traceValue(state.handle.value)]],
        true,
      ),
      action: { k: 'dispose', state },
    });
  }

  holdTarget(o: HostObject) {
    this.targetControl(o, 'hold');
  }
  releaseTarget(o: HostObject) {
    this.targetControl(o, 'release');
  }
  cancelTarget(o: HostObject) {
    this.targetControl(o, 'cancel');
  }
  /** Queued. Cancels the Target's work and disposes it for good (Target Retirement). */
  retireTarget(o: HostObject) {
    this.targetControl(o, 'retire');
  }

  private targetControl(
    o: HostObject,
    control: 'hold' | 'release' | 'cancel' | 'retire',
  ) {
    this.requireUnreserved();
    const state = this.held(o);
    const object = traceValue(o.value);
    // Work for a disposed object can still be queued at its parent, so a
    // retirement blocks it too, unless the object is already retired.
    const blocked =
      this.pumping &&
      !this.finishingPump &&
      control !== 'release' &&
      (control === 'retire' ? !state.retired : !state.disposed);
    const line = recordLine(
      control + '-target',
      [],
      [
        ['object', object],
        ['blocked', blocked ? 'yes' : null],
      ],
      true,
    );
    if (state.disposed && control === 'hold') {
      this.recordRefusal(line, 'invalid value');
      throw new HostError('invalid value', 'disposed target');
    }
    if (blocked) {
      state.blocks = (state.blocks ?? 0) + 1;
      this.pushInput({
        urgent: true,
        action: { k: 'record' },
        line: recordLine(
          'block-target',
          [],
          [
            ['object', object],
            ['action', control],
          ],
          true,
        ),
      });
    }
    this.queueInput({ line, action: { k: 'target', control, state, blocked } });
  }

  // A retirement at its FIFO position: the owner's Stop, the Target's
  // cancellation sweep, then disposed for good (Target Retirement).
  private retire(state: ObjectState) {
    if (!state.disposed && state.owner) {
      this.stopState(
        this.scripts.find(s => s.name === state.owner)!,
        'owner disposed',
      );
    }
    this.cancelTargetWork(state);
    state.held = false;
    state.disposed = true;
    state.retired = true;
  }

  // A Delivery, Request or Decision whose Target was retired before it
  // drained: refused, naming its delivery, with no Run and no mailbox.
  private refuseRetired(delivery: Delivery) {
    delivery.unsubscribe?.();
    this.drainReports.push({
      kind: 'host error',
      code: 'target retired',
      delivery: delivery.id!,
    });
    this.trace?.(recordLine('refused', [], [['code', '"target retired"']]));
    const error = new HostError('target retired', 'retired target');
    delivery.request?.reject(error);
    const decision = delivery.ballot?.decision;
    if (decision && !decision.settled) {
      decision.settled = true;
      decision.unsubscribe?.();
      decision.reject?.(error);
    }
  }

  // The nearest Owning Script from an object up its parents, skipping
  // disposed objects (chapter 5, The Message Path).
  private route(
    from: ObjectState | null,
  ): { at: ObjectState; s: ScriptState } | null {
    for (let x = from; x; x = x.parent) {
      if (!x.disposed && x.owner) {
        const s = this.scripts.find(other => other.name === x!.owner);
        if (s) {
          return { s, at: x };
        }
      }
    }
    return null;
  }

  // A Script's send that finds no Owning Script: an `unhandled` report with
  // no Delivery id (chapter 5). The Run's records write its trace line.
  private unhandledSend(
    message: string,
    args: Value[],
    target: ObjectState | null,
  ) {
    this.drainReports.push({
      kind: 'unhandled',
      message: { name: message, args },
      ...(target ? { target: target.handle } : {}),
    });
  }

  // A message past the last Owning Script: `unhandled`, and a `send … and
  // wait` or Request for it fails with `send failed`.
  private unhandled(delivery: Delivery, reports: Report[], run?: string) {
    this.trace?.(
      recordLine(
        'unhandled',
        [delivery.id],
        [
          ['message', delivery.message],
          [
            'args',
            delivery.args.length ? traceValue(listValues(delivery.args)) : null,
          ],
          [
            'target',
            delivery.target ? traceValue(delivery.target.handle.value) : null,
          ],
        ],
      ),
    );
    this.session?.runs({
      k: 'unhandled',
      ...(run ? { run } : {}),
      message: delivery.message,
      args: delivery.args,
    });
    reports.push({
      kind: 'unhandled',
      ...(delivery.id ? { delivery: delivery.id } : {}),
      message: { name: delivery.message, args: delivery.args },
      ...(delivery.target ? { target: delivery.target.handle } : {}),
    });
    this.seal(delivery, { verdict: 'allowed' });
    this.answer(delivery, { kind: 'unhandled' });
  }

  // Settle what waits on a message's Run: a sender's reply, or a Request.
  private answer(
    delivery: Delivery,
    outcome: Outcome | { kind: 'stopped' | 'function gone' },
  ) {
    delivery.unsubscribe?.();
    if (delivery.reply) {
      this.settleReply(
        delivery.reply,
        outcome.kind === 'completed'
          ? { k: 'reply', value: outcome.result }
          : {
              k: 'send failed',
              reason: outcome.kind,
              error: outcome.kind === 'errored' ? outcome.error : null,
            },
      );
    }
    if (delivery.request) {
      if (outcome.kind === 'completed') {
        delivery.request.resolve(outcome.result);
      } else {
        delivery.request.reject(
          sendFailed(
            outcome.kind,
            outcome.kind === 'errored' ? outcome.error : null,
          ),
        );
      }
    }
  }

  private deliveryLine(
    record: string,
    id: string | null,
    to: string,
    m: Message,
    fn?: Value,
  ) {
    if (fn) {
      return recordLine(
        record,
        [id],
        [
          ['fn', traceValue(fn)],
          ...messageFields(m).filter(([key]) => key !== 'message'),
        ],
        true,
      );
    }
    return recordLine(record, [id], [['to', to], ...messageFields(m)], true);
  }

  /** Worker. One Clock reading, the queue drained, then turns until done (chapter 5). */
  pump(now: bigint, o: PumpOptions = {}): PumpResult {
    this.worker();
    return this.pumpWorker(now, o);
  }

  private pumpWorker(now: bigint, o: PumpOptions): PumpResult {
    if (this.lastClock !== null && now < this.lastClock) {
      this.trace?.(
        recordLine(
          'pump',
          [],
          [
            ['clock', formatInstant(now)],
            ['fuel-slice', o.fuelSlice ? String(o.fuelSlice) : null],
            ['fuel-cap', o.fuelCap ? String(o.fuelCap) : null],
          ],
          true,
        ),
      );
      this.trace?.(recordLine('refused', [], [['code', '"clock backwards"']]));
      throw new HostError('clock backwards');
    }
    this.pumping = true;
    this.debugPump = this.pumpAtClock(now, o);
    return advanceDebugPump(this.debugHost(), this.debugPump);
  }

  private *pumpAtClock(
    now: bigint,
    o: PumpOptions,
  ): Generator<DebugPause, PumpResult> {
    this.lastClock = now;
    this.rewound = false;
    this.drainCharges.clear();
    const firstRestorePump = this.restored;
    this.restored = false;
    const slice = o.fuelSlice ?? 0;
    const cap = o.fuelCap ?? 0;
    const drained = this.inputs;
    this.setInputs([]);
    const reports: Report[] = [];
    this.drainReports = reports;
    const inputLines: string[] = [];
    const outputLines: string[] = [];
    this.drainingTrace = outputLines;
    try {
      if (firstRestorePump) {
        const unresolved = [...this.objects.values()]
          .filter(o => o.disposed && o.held)
          .sort(
            (a, b) =>
              compareText(a.handle.kind.name, b.handle.kind.name) ||
              compareText(a.handle.id, b.handle.id),
          );
        for (const state of unresolved) {
          this.cancelTargetWork(state);
          state.held = false;
        }
      }
      for (const input of drained) {
        // A deferred line also selects Broadcast recipients at drain time, so
        // it runs with no Trace sink; other deferred lines are only text.
        if (input.traced) {
          if (input.action.k === 'broadcast') {
            this.broadcastLine(input.action);
          }
        } else if (typeof input.line === 'string') {
          inputLines.push(input.line);
        } else if (this.trace || input.action.k === 'broadcast') {
          inputLines.push(input.line());
        }
        // A held charge refusal's `refused` stays with its input line.
        if (input.action.k === 'refusal') {
          if (input.traced) {
            continue;
          }
          inputLines.push(
            recordLine(
              'refused',
              [],
              [['code', JSON.stringify(input.action.code)]],
            ),
          );
        } else {
          this.applyInput(input.action);
        }
      }
    } finally {
      this.drainingTrace = null;
    }
    for (const line of inputLines) {
      this.trace?.(line);
    }
    this.trace?.(
      recordLine(
        'pump',
        [],
        [
          ['clock', formatInstant(now)],
          ['fuel-slice', slice ? String(slice) : null],
          ['fuel-cap', cap ? String(cap) : null],
        ],
        true,
      ),
    );
    for (const line of outputLines) {
      this.trace?.(line);
    }
    if (firstRestorePump) {
      for (const id of [...this.unsettled].sort(compareCallIds)) {
        this.settleReply(id, { k: 'restore-fail', code: 'call lost' });
      }
      this.unsettled.clear();
    }
    for (const decision of this.discardedDecisions.sort(
      (a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)),
    )) {
      for (const ballot of decision.ballots) {
        if (!ballot.result) {
          ballot.result = {
            verdict: 'undecided',
            undecided: { script: '', outcome: 'cancelled' },
          };
        }
      }
      this.reportDecision(decision);
    }
    this.discardedDecisions = [];
    // Due timers fire in deadline order, then in the order they were set.
    for (const t of this.waits.takeDue(now)) {
      this.fireTimer(t);
    }
    let fuel = [...this.drainCharges.values()].reduce(
      (sum, cost) => sum + cost,
      0,
    );
    // Each Script's Fuel this Pump, against its slice less any debt.
    const spent = new Map<ScriptState, number>();
    const allowance = new Map<ScriptState, number>();
    for (const s of this.scripts) {
      spent.set(s, this.drainCharges.get(s) ?? 0);
      if (slice) {
        const available = slice - s.debt;
        allowance.set(s, Math.max(0, available));
        s.debt = available < 0 ? -available : 0;
      }
    }
    const capped = () => cap > 0 && fuel >= cap;
    const sliced = (s: ScriptState) =>
      slice > 0 && spent.get(s)! >= allowance.get(s)!;
    const preempt = (s: ScriptState) =>
      sliced(s) ? 'slice' : capped() ? 'cap' : null;
    // The Fuel a Script may spend before `preempt` would stop it.
    const room = (s: ScriptState) =>
      Math.min(
        slice > 0 ? allowance.get(s)! - spent.get(s)! : Infinity,
        cap > 0 ? cap - fuel : Infinity,
      );
    let progress = true;
    while (progress && !capped() && !this.rewound) {
      progress = false;
      for (const s of this.scripts) {
        if (!s.queue.length || sliced(s) || capped() || this.rewound) {
          continue;
        }
        const index = this.eligible(s);
        if (index < 0) {
          continue;
        }
        if (index > 0) {
          s.queue.unshift(...s.queue.splice(index, 1));
        }
        progress = true;
        yield* this.turn(
          s,
          reports,
          () => preempt(s),
          () => room(s),
          cost => {
            spent.set(s, spent.get(s)! + cost);
            fuel += cost;
          },
        );
      }
    }
    for (const s of this.scripts) {
      if (slice && spent.get(s)! > allowance.get(s)!) {
        s.debt += spent.get(s)! - allowance.get(s)!;
      }
    }
    this.landUrgentInputs();
    for (const s of this.scripts) {
      if (s.stopped) {
        this.dropStoppedMailbox(s);
      }
    }
    const state = this.rewound
      ? 'rewound'
      : this.scripts.length && this.scripts.every(s => s.stopped)
        ? 'stopped'
        : this.scripts.some(s => this.eligible(s) >= 0)
          ? 'sliced'
          : 'idle';
    this.rewound = false;
    const next = this.nextDeadline();
    this.finishingPump = true;
    this.trace?.(
      recordLine(
        'pumped',
        [],
        [
          ['state', state],
          ['fuel', String(fuel)],
          ['next', next === null ? null : formatInstant(next)],
        ],
      ),
    );
    this.flushAccounting(reports);
    this.settleCharges();
    return {
      state,
      ...(next === null ? {} : { nextDeadline: next }),
      fuelUsed: fuel,
      reports,
    };
  }

  // An admitted message follows its live path before any dispatch or observation.
  // Moving is no new admission: it joins the destination tail even past its depth.
  private moveDelivery(
    s: ScriptState,
    delivery: Delivery,
    reports: Report[],
  ): boolean {
    const path = delivery.path;
    if (!path) {
      return false;
    }
    const next = this.route(path.after ? path.from.parent : path.from);
    if (next?.s === s) {
      delivery.at = next.at;
      return false;
    }
    s.queue.shift();
    if (next) {
      this.acceptDelivery(next.s, { ...delivery, at: next.at });
    } else {
      this.unhandled(delivery, reports);
    }
    return true;
  }

  // A Script's turn: its queue's head runs until it ends or is preempted.
  private *turn(
    s: ScriptState,
    reports: Report[],
    preempt: () => 'slice' | 'cap' | null,
    room: () => number,
    charge: (fuel: number) => void,
  ): Generator<DebugPause, void> {
    if (s.stopped) {
      this.dropStoppedMailbox(s);
      return;
    }
    let head = s.queue[0]!;
    let how: 'start' | 'continue' | 'resume' = 'continue';
    if (!('run' in head)) {
      const delivery = head;
      if (this.moveDelivery(s, delivery, reports)) {
        return;
      }
      if (!delivery.fn) {
        // Observation belongs to the waiting Runs, but spends this Script's
        // slice and the Group cap before the incoming Run's first instruction.
        charge(this.observe(s, delivery));
      }
      if (delivery.during && !s.loaded.clauses.has('error')) {
        s.queue.shift();
        return;
      }
      const limits = Object.fromEntries(
        Object.entries(delivery.limits).map(([name, value]) => [
          name,
          Math.min(value!, s.limits[name as LimitName]),
        ]),
      );
      const run = delivery.fn
        ? Run.fromFunction(s.loaded, delivery.fn, delivery.args, {
            ...s.limits,
            ...limits,
          })
        : dispatch(
            s.loaded,
            delivery.message,
            delivery.args,
            limits,
            // A Broadcast, a Decision and an `error` message never reach a
            // Fallback Handler, anywhere on their path (ADR 0064).
            !delivery.broadcast && !delivery.ballot && !delivery.during,
          );
      // At this Run's end, the rest of the queue is what the Script keeps.
      run.persistentState = () => this.persistentState(s, 1);
      head = {
        id: `${s.name}/r${++s.runs}`,
        delivery,
        run,
        resuming: false,
      };
      this.accountStart(s, head);
      run.id = head.id;
      run.host = this.hostFor(s, run, delivery.id);
      if (delivery.during) {
        run.setDuring(delivery.during);
      }
      // The object it was delivered to, or for a message to a Script, the
      // Script's owner (chapter 5, `the target`).
      run.target = delivery.fn
        ? nothing
        : ((delivery.target ?? s.owner)?.handle.value ?? nothing);
      s.queue[0] = head;
      how = 'start';
    }
    const running = head;
    if (running.resuming) {
      running.resuming = false;
      how = 'resume';
    } else if (how === 'continue') {
      // Clear any open-Join member timers armed while this Run was preempted.
      this.waits.cancelTimers(running);
    }
    const { run } = running;
    this.debugController?.attach(
      run,
      running.delivery.reply,
      running.delivery.id,
    );
    const fuel0 = run.fuel;
    const alloc0 = run.alloc;

    const earlierRuns = () =>
      this.runsOf(s).filter(
        r => r !== running && r.selected && sameClause(r, running),
      );
    const replaceEarlier = () => {
      for (const r of earlierRuns()) {
        if (!r.run.openVerdict) {
          this.cancelRunning(s, r);
        }
      }
    };
    const dispatchPaid = () => {
      const clause = run.selectedClause;
      if (clause?.policy === 'replacing') {
        replaceEarlier();
      }
      if (clause && !clause.deciding && !run.done) {
        this.seal(running.delivery, { verdict: 'allowed' });
      }
    };
    const selected = () => {
      const clause = run.selectedClause;
      if (!running.selected && clause) {
        const earlier = earlierRuns();
        if (
          !run.acceptClause(
            earlier.length > 0 &&
              (clause.policy === 'queued' || clause.policy === 'dropping'),
          )
        ) {
          return;
        }
        running.selected = true;
        if (clause.policy === 'dropping' && earlier.length) {
          run.drop();
          return;
        }
        if (clause.policy === 'queued' && earlier.length) {
          running.parked = run.park();
        }
        if (clause.policy === 'replacing' && !run.clauseChargePending) {
          replaceEarlier();
        }
        if (!clause.deciding && !run.done && !run.clauseChargePending) {
          this.seal(running.delivery, { verdict: 'allowed' });
        }
        run.openVerdict =
          clause.deciding === true &&
          !!running.delivery.ballot &&
          !running.delivery.ballot.result;
      }
    };
    this.active = { s, running, records: run.records.length };
    const cleanupReady = !!running.cleanupReady;
    if (cleanupReady) {
      running.cleanupReady = false;
    }
    run.enterDispatch(how, cleanupReady);
    selected();
    charge(run.fuel - fuel0);
    let last = run.fuel;
    let by: 'slice' | 'cap' | null = null;
    // Write a step's records and settle what it changed.
    const stepped = () => {
      run.finishInstruction();
      this.writeRecords(running, this.active!.records);
      this.active!.records = run.records.length;
      if (run.effectStateUnknown) {
        this.stopUnknownEffects();
      }
      selected();
      charge(run.fuel - last);
      last = run.fuel;
    };
    while (
      !run.done &&
      !run.suspended &&
      !running.parked &&
      !s.stopped &&
      !running.rewound
    ) {
      // Instructions that write no record need none of this loop's per-step
      // work once the clause is selected (a function Run has none), while no
      // debugger watches them.
      if (
        (running.selected || running.delivery.fn) &&
        !this.debugController &&
        !machineDebug.get(run)
      ) {
        if (run.stepMany(room())) {
          stepped();
          continue;
        }
        charge(run.fuel - last);
        last = run.fuel;
      }
      // Selection/parking can fault without stepping an instruction. Finish
      // that deferred fault before a cap or slice may end this stretch.
      by = machineDebug.get(run)?.pending || run.holding ? null : preempt();
      if (by) {
        break;
      }
      const pause = this.debugController?.boundary(run, s.name);
      if (pause) {
        yield pause;
        this.landUrgentInputs();
        if (run.done || run.suspended || s.stopped || running.rewound) {
          break;
        }
      }
      const debug = machineDebug.get(run);
      if (debug?.pending) {
        const pending = debug.pending;
        debug.pending = null;
        debug.fault = null;
        pending();
      } else {
        run.step(
          running.selected && run.clauseChargePending
            ? dispatchPaid
            : undefined,
        );
      }
      while (debug?.pending) {
        // What the deferred step wrote comes before any input at its pause.
        this.writeRecords(running, this.active!.records);
        this.active!.records = run.records.length;
        const faultPause = this.debugController!.boundary(run, s.name)!;
        const cancelling = run.cancelling;
        yield faultPause;
        this.landUrgentInputs();
        if (
          s.stopped ||
          run.done ||
          running.rewound ||
          run.cancelling !== cancelling
        ) {
          debug.pending = null;
          debug.fault = null;
          break;
        }
        const pending = debug.pending;
        debug.pending = null;
        debug.fault = null;
        pending();
      }
      stepped();
    }
    let outcome = run.ended;
    if (outcome?.kind === 'completed' && outcome.veto && !run.openVerdict) {
      this.trace?.(recordLine('note', [running.id], [['kind', 'no-verdict']]));
    }
    if (outcome) {
      this.debugController?.ended(run);
      s.suspended.delete(running);
      this.waits.cancelTimers(running);
    }
    if (outcome) {
      this.writeEnding(running, outcome);
    }
    if ((run.done || run.suspended) && !s.stopped) {
      this.finalizeEffects(running);
    }
    if (run.effectStateUnknown) {
      this.stopUnknownEffects();
    }
    outcome = run.ended;
    this.active = null;
    if (run.suspended) {
      this.releaseRecords(running);
    }
    const { handler, fallback } = this.handlerOf(s, running, outcome);
    const observe = (end: string, until?: bigint) =>
      this.session?.runs({
        k: 'seg',
        run: running.id,
        how,
        ...(how === 'start' && running.delivery.id
          ? { delivery: running.delivery.id }
          : {}),
        end,
        ...(until === undefined || !isInstant(until) ? {} : { until }),
        calls: end === 'stop' ? [] : (this.waitView(running).calls ?? []),
      });
    const start: [string, string | null][] =
      this.trace && how === 'start'
        ? [
            ['delivery', running.delivery.id],
            ['broadcast', running.delivery.broadcast ?? null],
            ['from', running.delivery.from],
            ['handler', handler],
            ['fallback', fallback ? 'yes' : null],
            // No clause matched an unhandled Run.
            [
              'clause',
              run.clauseNumber && outcome?.kind !== 'unhandled'
                ? String(run.clauseNumber)
                : null,
            ],
            [
              'fn',
              running.delivery.fn ? traceValue(running.delivery.fn) : null,
            ],
          ]
        : [];
    const stretch: [string, string][] = this.trace
      ? [
          ['fuel', String(run.fuel - fuel0)],
          ['alloc', String(run.alloc - alloc0)],
        ]
      : [];
    if (running.rewound) {
      this.trace?.(
        recordLine(
          'seg',
          [running.id, how],
          [
            ...start,
            ...stretch,
            ['state', String(this.persistentState(s))],
            ['end', 'rewind'],
          ],
        ),
      );
      observe('rewind');
      return;
    }
    if (s.stopped) {
      this.trace?.(
        recordLine(
          'seg',
          [running.id, how],
          [
            ...start,
            ...stretch,
            ['state', String(this.persistentState(s))],
            ['end', 'stop'],
          ],
        ),
      );
      observe('stop');
      this.activeStop?.();
      this.activeStop = null;
      return;
    }
    if (running.parked && !outcome) {
      s.queue.shift();
      s.parked.push(running);
      markRest(running, running.run);
      lastWaits.set(running, {
        ...lastWaits.get(running),
        suspendedAt: 'park',
      });
      this.trace?.(
        recordLine(
          'seg',
          [running.id, how],
          [
            ...start,
            ...stretch,
            ['state', String(this.persistentState(s))],
            ['end', 'park'],
          ],
        ),
      );
      observe('park');
      return;
    }
    if (!outcome && run.suspended) {
      const suspension = run.suspended;
      s.queue.shift();
      const deadline = this.suspended(s, running, suspension);
      this.trace?.(
        recordLine(
          'seg',
          [running.id, how],
          [
            ...start,
            ...stretch,
            ['state', String(this.persistentState(s))],
            ['end', suspendReason(suspension)],
            [
              'until',
              deadline === null || !isInstant(deadline)
                ? null
                : formatInstant(deadline),
            ],
            [
              'mode',
              suspension.k === 'join' && suspension.mode !== 'all'
                ? suspension.mode
                : null,
            ],
          ],
        ),
      );
      observe(suspendReason(suspension), deadline ?? undefined);
      this.seal(running.delivery, { verdict: 'allowed' });
      run.openVerdict = false;
      return;
    }
    if (!outcome) {
      markRest(running, running.run);
      // A preempted Run's started Join Members already have live deadlines
      // (chapter 5, Joins).
      for (const m of running.run.openJoinPending()) {
        this.waits.timer(
          m.at,
          memberTimerAction(m),
          running,
          m.order ?? this.waits.reserve(),
        );
      }
      this.trace?.(
        recordLine(
          'preempt',
          [running.id, how],
          [...start, ['by', by], ...stretch],
        ),
      );
      this.writeCancellationAbandons(run);
      return;
    }
    s.queue.shift();
    this.trace?.(
      recordLine(
        'seg',
        [running.id, how],
        [
          ...start,
          ...stretch,
          ['state', String(this.persistentState(s))],
          ['end', endReason(outcome)],
          [
            'value',
            outcome.kind === 'completed' &&
            outcome.veto?.kind !== 'nothing' &&
            outcome.veto
              ? traceValue(outcome.veto)
              : null,
          ],
        ],
      ),
    );
    observe(endReason(outcome));
    if (outcome.kind === 'completed' && !outcome.passed) {
      this.seal(
        running.delivery,
        outcome.veto
          ? {
              verdict: 'vetoed',
              veto: { script: s.name, run: running.id, reason: outcome.veto },
            }
          : { verdict: 'allowed' },
      );
    }
    this.writeCancellationAbandons(run);
    run.openVerdict = false;
    this.endRun(s, running, outcome, reports, handler, fallback);
  }

  // A Run a Fallback Handler clause took names the message's Selector as
  // its Handler; one that ended unhandled took no clause (ADR 0064).
  private handlerOf(
    s: ScriptState,
    running: Running,
    outcome: Outcome | null,
  ): { fallback: boolean; handler: string | null } {
    const fallback = running.run.fallback && outcome?.kind !== 'unhandled';
    const handler =
      !running.delivery.fn &&
      (fallback || s.loaded.clauses.has(running.delivery.message))
        ? running.delivery.message
        : null;
    return { fallback, handler };
  }

  // A fault's records and its abandonments, or a failed cleanup's record.
  private writeEnding(running: Running, outcome: Outcome) {
    if (outcome.kind === 'limit fault') {
      this.trace?.(
        recordLine(
          'fault',
          [running.id],
          [
            ['limit', faultNames[outcome.limit] ?? outcome.limit],
            ['at', `${outcome.unit}:${outcome.pc}`],
            ['pos', `${outcome.line}:${outcome.col}`],
            ['rollback', idList(outcome.rollback)],
          ],
        ),
      );
      for (const id of running.run.faultAbandons) {
        this.trace?.(recordLine('abandon', [id], []));
      }
    }
    if (outcome.kind === 'cancelled' && outcome.cleanupFailed) {
      const failed = outcome.cleanupFailed;
      this.trace?.(
        recordLine(
          'cleanup-failed',
          [running.id],
          [
            ['code', 'code' in failed ? JSON.stringify(failed.code) : null],
            [
              'limit',
              'limit' in failed
                ? (faultNames[failed.limit] ?? failed.limit)
                : null,
            ],
          ],
        ),
      );
    }
  }

  private writeCancellationAbandons(run: Run) {
    for (const id of run.cancellationAbandons) {
      this.trace?.(recordLine('abandon', [id], []));
    }
    run.cancellationAbandons = [];
  }

  // The Host-side report of a `host error`, beside its `call-failed` record.
  private callFailed(
    script: string,
    rec: Extract<MachineRunRecord, { kind: 'call-failed' }>,
  ): Report {
    const dot = rec.op.indexOf('.');
    const grant = rec.op.slice(0, dot);
    return {
      kind: 'call failed',
      script,
      call: rec.id,
      operation: {
        capability:
          this.scripts.find(s => s.name === script)?.grants.get(grant)
            ?.capability.name ?? grant,
        operation: rec.op.slice(dot + 1),
      },
      detail: rec.detail,
    };
  }

  // A suspended Run has committed its Segment, so it can't be rewound and the
  // Trace has its records. It keeps only its pending calls, for their
  // arguments, and its latest Recovery Offer choice, which restore checks
  // against its attempt count. A long-lived Run's save then doesn't grow
  // with every call it has made (#1119).
  private releaseRecords(running: Running) {
    const { run } = running;
    const written = running.recordsWritten ?? 0;
    let lastOffer = -1;
    run.records.forEach((r, i) => {
      if (r.kind === 'offer-chosen') {
        lastOffer = i;
      }
    });
    const kept = run.records.filter(
      (r, i) =>
        i >= written ||
        i === lastOffer ||
        (r.kind === 'call' && run.pendingCall(r.id) !== undefined),
    );
    if (kept.length !== run.records.length) {
      running.recordsWritten = written - (run.records.length - kept.length);
      run.records = kept;
    }
  }

  private writeRecords(running: Running, records0: number) {
    const { run } = running;
    for (
      let i = Math.max(records0, running.recordsWritten ?? 0);
      i < run.records.length;
      i++
    ) {
      running.recordsWritten = i + 1;
      const rec = run.records[i]!;
      if (rec.kind === 'scope') {
        this.trace?.(
          recordLine(
            'scope',
            [rec.id],
            [
              ['grant', rec.grant],
              ['name', rec.name],
              ['action', rec.action],
            ],
          ),
        );
        continue;
      }
      if (rec.kind === 'effect') {
        this.trace?.(
          recordLine(
            'effect',
            [rec.segment],
            [
              ['grant', rec.grant],
              ['phase', rec.phase],
              ['status', rec.status],
            ],
          ),
        );
        continue;
      }
      if (rec.kind === 'effect-failure') {
        this.trace?.(
          recordLine(
            'effect-failure',
            [running.id],
            [
              ['grant', rec.grant],
              ['segment', rec.segment],
              ['phase', rec.phase],
              ['status', rec.status],
              ['scope', rec.scope ?? null],
            ],
          ),
        );
        this.drainReports.push({
          kind: 'effect failure',
          script: run.script.name,
          run: running.id,
          grant: rec.grant,
          segment: rec.segment,
          phase: rec.phase,
          status: rec.status,
          ...(rec.scope ? { scope: rec.scope } : {}),
          detail: rec.detail,
        });
        if (rec.phase === 'abandon') {
          this.releaseGrant(
            this.scripts.find(s => s.name === run.script.name)!,
            rec.grant,
            'disable',
          );
        }
        continue;
      }
      if (rec.kind === 'abandon') {
        this.trace?.(recordLine('abandon', [rec.id], []));
        continue;
      }
      if (rec.kind === 'unhandled') {
        const target = rec.up
          ? (this.scripts.find(s => s.name === run.script.name)?.owner?.handle
              .value ?? null)
          : rec.target;
        this.trace?.(
          recordLine(
            'unhandled',
            [],
            [
              ['message', rec.message ?? null],
              [
                'args',
                rec.args.length ? traceValue(listValues(rec.args)) : null,
              ],
              ['target', target ? traceValue(target) : null],
            ],
          ),
        );
        this.session?.runs({
          k: 'unhandled',
          run: running.id,
          message: rec.message ?? '',
          args: rec.args,
        });
        continue;
      }
      if (rec.kind === 'prop') {
        this.trace?.(
          recordLine(
            'prop',
            [running.id],
            [
              ['object', traceValue(rec.object)],
              ['name', rec.name],
              ['op', rec.op],
              ['selector', rec.selector ? traceValue(rec.selector) : null],
              ['value', rec.value ? traceValue(rec.value) : null],
              ['error', rec.error ? traceValue(rec.error) : null],
            ],
          ),
        );
        continue;
      }
      if (rec.kind === 'call') {
        this.trace?.(
          recordLine(
            'call',
            [rec.id],
            [
              ['op', rec.op],
              ['args', traceValue(listValues(rec.args))],
              ['result', rec.result ? traceValue(rec.result) : null],
              ['error', rec.error ? traceValue(rec.error) : null],
              ['charged', rec.charged ? String(rec.charged) : null],
              ['charge-refused', rec.chargeRefused ? 'yes' : null],
              ['automatic', rec.automatic ? 'yes' : null],
            ],
          ),
        );
        this.session?.runs({ k: 'call', call: rec.id, run: running.id });
        continue;
      }
      if (rec.kind === 'call-failed') {
        if (rec.id) {
          this.trace?.(recordLine('call-failed', [rec.id], [['op', rec.op]]));
          this.session?.runs({ k: 'call', call: rec.id, run: running.id });
        }
        this.drainReports.push(this.callFailed(run.script.name, rec));
        continue;
      }
      if (rec.kind === 'send') {
        this.trace?.(
          recordLine(
            'send',
            [rec.id ?? running.id],
            [
              ['to', rec.to],
              ['message', rec.message ?? null],
              ['fn', rec.fn ? traceValue(rec.fn) : null],
              [
                'args',
                rec.args.length ? traceValue(listValues(rec.args)) : null,
              ],
              ['wait', rec.join ? 'join' : rec.id ? 'yes' : null],
            ],
          ),
        );
        continue;
      }
      if (rec.kind === 'offer-chosen' || rec.kind === 'offer-entered') {
        this.trace?.(
          recordLine(
            rec.kind,
            [running.id],
            [
              ['attempt', String(rec.attempt)],
              ...(rec.kind === 'offer-chosen'
                ? ([
                    ['name', traceValue(text(rec.name))],
                    ['at', `${rec.at.unit}:${rec.at.pc}`],
                  ] as [string, string][])
                : []),
              ['target', `${rec.target.unit}:${rec.target.pc}`],
              ...(rec.kind === 'offer-chosen' && rec.args.length
                ? ([['args', traceValue(listValues(rec.args))]] as [
                    string,
                    string,
                  ][])
                : []),
            ],
          ),
        );
        continue;
      }
      const at = `${rec.unit}:${rec.pc}`;
      const pos = `${rec.line}:${rec.col}`;
      this.trace?.(
        rec.kind === 'raise'
          ? recordLine(
              'raise',
              [running.id],
              [
                ['code', JSON.stringify(rec.code)],
                ['at', at],
                ['pos', pos],
              ],
            )
          : recordLine(
              'guard-skip',
              [running.id],
              [
                ['at', at],
                ['pos', pos],
                [
                  'code',
                  rec.code === undefined ? null : JSON.stringify(rec.code),
                ],
                ['value', rec.value ? traceValue(rec.value) : null],
              ],
            ),
      );
    }
  }

  private endRun(
    s: ScriptState,
    running: Running,
    outcome: Outcome,
    reports: Report[],
    handler: string | null,
    fallback: boolean,
  ) {
    const { run, delivery } = running;
    this.accumulateRunCosts(s, run);
    if (outcome.kind === 'limit fault') {
      s.faults++;
    }
    const word =
      outcome.kind === 'limit fault'
        ? 'limit-fault'
        : outcome.kind === 'effect failed'
          ? 'effect-failed'
          : outcome.kind;
    const result = outcome.kind === 'completed' ? outcome.result : null;
    const error = outcome.kind === 'errored' ? outcome.error : null;
    const limit =
      outcome.kind === 'limit fault' ? limitWord(outcome.limit) : null;
    this.trace?.(
      recordLine(
        'run',
        [running.id],
        [
          ['outcome', word],
          ['delivery', delivery.id],
          ['broadcast', delivery.broadcast ?? null],
          ['handler', handler],
          ['fallback', fallback ? 'yes' : null],
          ['fn', delivery.fn ? traceValue(delivery.fn) : null],
          [
            'value',
            result && result.kind !== 'nothing' ? traceValue(result) : null,
          ],
          ['error', error ? traceValue(error) : null],
          ['limit', limit],
          [
            'effect',
            outcome.kind === 'effect failed'
              ? traceValue(
                  map([
                    ['grant', text(outcome.effect.grant)],
                    ['segment', text(outcome.effect.segment)],
                    ['phase', text(outcome.effect.phase)],
                    ['status', text(outcome.effect.status)],
                    ...(outcome.effect.scope
                      ? [
                          ['scope', text(outcome.effect.scope)] as [
                            string,
                            Value,
                          ],
                        ]
                      : []),
                  ]),
                )
              : null,
          ],
          [
            'mismatches',
            (outcome.kind === 'unhandled' || fallback) && run.mismatches.length
              ? traceValue(mismatchesValue(run.mismatches))
              : null,
          ],
          ['fuel', String(run.fuel)],
          ['alloc', String(run.alloc)],
        ],
      ),
    );
    this.session?.runs({
      k: 'run',
      run: running.id,
      outcome: word,
      ...(delivery.id ? { delivery: delivery.id } : {}),
      ...(error ? { error } : {}),
    });
    this.accountEnd(running, 'terminal');
    // Assigned in the report's key order rather than spread (#2235).
    const end: Partial<RunEnd> = { kind: 'run end' };
    end.script = s.name;
    end.run = running.id;
    if (delivery.id) {
      end.delivery = delivery.id;
    }
    if (delivery.broadcast) {
      end.broadcast = delivery.broadcast;
    }
    if (handler) {
      end.handler = handler;
    }
    if (fallback) {
      end.fallback = fallback;
    }
    if (outcome.kind === 'cancelled' && outcome.cleanupFailed) {
      end.cleanupFailed =
        'code' in outcome.cleanupFailed
          ? outcome.cleanupFailed
          : {
              limit: limitWord(outcome.cleanupFailed.limit) as Exclude<
                LimitWord,
                'fuel'
              >,
            };
    }
    end.outcome = outcome.kind;
    if (outcome.kind === 'effect failed') {
      end.effect = outcome.effect;
    }
    if (result) {
      end.result = result;
    }
    if (error) {
      end.error = scriptError(error);
    }
    if (limit) {
      end.limit = limit;
    }
    if (outcome.kind === 'errored') {
      end.at = location(outcome.at);
    } else if (outcome.kind === 'limit fault') {
      end.at = location(outcome);
    }
    end.fuel = run.fuel;
    end.alloc = run.alloc;
    reports.push(end as RunEnd);
    if (
      outcome.kind === 'errored' ||
      outcome.kind === 'limit fault' ||
      outcome.kind === 'cancelled' ||
      outcome.kind === 'dropped' ||
      outcome.kind === 'effect failed'
    ) {
      this.seal(delivery, {
        verdict: 'undecided',
        undecided: { script: s.name, run: running.id, outcome: outcome.kind },
      });
    }
    if (outcome.kind === 'errored' && delivery.message !== 'error') {
      const waiting =
        s.queue.filter(item => !('run' in item)).length + s.incoming;
      if (waiting >= s.limits.mailboxDepth) {
        this.trace?.(
          recordLine('note', [running.id], [['kind', 'error-dropped']]),
        );
      } else {
        s.queue.push({
          id: null,
          from: running.id,
          ancestry: {
            rootDelivery: this.ancestry(delivery).rootDelivery,
            parentRun: running.id,
          },
          at: s.owner,
          target: s.owner,
          message: 'error',
          args: [outcome.error],
          limits: {},
          reply: null,
          request: null,
          during: map([
            delivery.fn
              ? ['fn', delivery.fn]
              : ['name', text(delivery.message)],
            ['args', listValues(delivery.args)],
          ]),
        });
      }
    }
    // The `error` message goes ahead of the clause's next parked Run (chapter 6).
    this.releaseParked(s, running);
    if (
      delivery.during &&
      (outcome.kind === 'unhandled' ||
        (outcome.kind === 'completed' && outcome.passed))
    ) {
      return;
    }
    if (
      delivery.broadcast &&
      (outcome.kind === 'unhandled' ||
        (outcome.kind === 'completed' && outcome.passed))
    ) {
      this.seal(delivery, { verdict: 'allowed' });
      return;
    }
    if (
      outcome.kind === 'unhandled' ||
      (outcome.kind === 'completed' && outcome.passed)
    ) {
      // It climbs on from the parent of the object whose Owning Script
      // received it, to the next Owning Script up (chapter 5).
      const next = this.route(delivery.at?.parent ?? null);
      if (!next) {
        this.unhandled(delivery, reports, running.id);
        return;
      }
      const waiting =
        next.s.queue.filter(item => !('run' in item)).length + next.s.incoming;
      if (waiting >= next.s.limits.mailboxDepth) {
        this.trace?.(
          recordLine('note', [running.id], [['kind', 'climb-full']]),
        );
        this.unhandled(delivery, reports, running.id);
        return;
      }
      next.s.queue.push({
        ...delivery,
        at: next.at,
        target: delivery.target ?? s.owner,
        path: { after: true, from: delivery.at! },
      });
      return;
    }
    this.answer(delivery, outcome);
  }

  private releaseParked(s: ScriptState, ended: Running) {
    const same = (r: Running) =>
      !r.delivery.fn && !ended.delivery.fn && sameClause(r, ended);
    if (this.findRun(s, r => !r.parked && same(r))) {
      return;
    }
    const next = s.parked.find(same);
    if (!next) {
      return;
    }
    s.parked = s.parked.filter(r => r !== next);
    next.parked = false;
    next.resuming = true;
    s.queue.push(next);
  }

  /** A Script's Persistent State: its Script Variables and the messages it holds. */
  private persistentState(s: ScriptState, skip = 0): number {
    let total = s.loaded.variablesSize();
    for (const r of [...s.suspended, ...s.parked]) {
      total += r.run.size();
    }
    for (const item of s.queue.slice(skip)) {
      total += 'run' in item ? item.run.size() : messageSize(item);
    }
    return total;
  }

  /** The logical size of a Script's queued messages, without its Runs. */
  private mailboxSize(s: ScriptState): number {
    let total = 0;
    for (const item of s.queue) {
      if (!('run' in item)) {
        total += messageSize(item);
      }
    }
    return total;
  }

  /** Worker, and the Host Input `vars`: the Group, read without changing it. */
  // What a suspended Run waits for, as its `seg` record wrote it.
  private waitView(
    running: Running,
  ): Pick<RunView, 'calls' | 'until' | 'wait'> {
    const sus = running.run.suspended;
    if (!sus) {
      return {};
    }
    // A call's own deadline shows only inside a Timeout Block.
    const until = this.waits.until(running, !!sus.deadline && sus.k !== 'join');
    const calls =
      sus.k === 'ask'
        ? [sus.call.id]
        : sus.k === 'send' || sus.k === 'call-value'
          ? [sus.id]
          : sus.k === 'join'
            ? this.waits.pendingMembers(sus.members).map(m => m.id)
            : [];
    return {
      wait: suspendReason(sus),
      ...(until === undefined || !isInstant(until) ? {} : { until }),
      ...(calls.length ? { calls } : {}),
    };
  }

  private runStatus(s: ScriptState, item: Running): RunView['status'] {
    if (item.parked) {
      return 'parked';
    }
    if (s.suspended.has(item)) {
      return 'suspended';
    }
    return item.resuming ? 'ready' : 'preempted';
  }

  liveRuns(): LiveRun[] {
    this.workerBoundary();
    return Array.from(this.holders(), ({ running, s }): LiveRun => {
      const target = this.targetOf(s, running.delivery)?.handle;
      const row: LiveRun = {
        id: running.id,
        script: s.name,
        status: this.runStatus(s, running),
      };
      if (target) {
        row.target = [target.kind.name, target.id];
      }
      return row;
    });
  }

  inspect(): Inspection {
    this.workerBoundary();
    this.trace?.(recordLine('vars', [], [], true));
    const view = this.inspection();
    for (const s of view.scripts) {
      this.trace?.(
        recordLine(
          'vars',
          [s.name],
          s.vars.map(([n, v]) => [n, traceValue(v)]),
        ),
      );
    }
    return view;
  }

  private inspection(): Inspection {
    const scripts = this.scripts.map(s => {
      const vars = s.loaded.variableNames.map(
        (n, i) => [n, s.loaded.variables[i] ?? nothing] as [string, Value],
      );
      return {
        name: s.name,
        ...(s.disabled.size
          ? { disabledGrants: [...s.disabled].sort(compareText) }
          : {}),
        ...(s.forbidSuspension ? { forbidSuspension: true as const } : {}),
        vars,
        runs: this.runsOf(s).map(item => ({
          id: item.id,
          status: this.runStatus(s, item),
          handler: item.delivery.fn?.toString() ?? item.delivery.message,
          ...(s.suspended.has(item) ? this.waitView(item) : {}),
        })),
        mailbox: s.queue.flatMap((item): MessageView[] =>
          'run' in item
            ? []
            : [
                {
                  ...(item.id === null ? {} : { delivery: item.id }),
                  ...(item.from === null ? {} : { from: item.from }),
                  message: {
                    name: item.fn?.toString() ?? item.message,
                    args: item.args.slice(),
                  },
                },
              ],
        ),
      };
    });
    const heldTargets = [...this.objects.values()]
      .filter(o => o.held || o.blocks)
      .map(({ handle }): [string, string] => [handle.kind.name, handle.id])
      .sort(([a, b], [c, d]) => compareText(a, c) || compareText(b, d));
    return heldTargets.length ? { scripts, heldTargets } : { scripts };
  }
}

// The end reason of a stretch that suspended: its instruction's name.
const suspendReasons: Record<Suspension['k'], string> = {
  wait: 'wait',
  ask: 'ask-wait',
  send: 'send-wait',
  'call-value': 'call-value-wait',
  join: 'join-end',
  'wait-for': 'wait-for',
};
// A musical `wait` waits on a call, yet is still a `wait`.
const suspendReason = (s: Suspension): string =>
  s.k === 'wait-for' && s.any
    ? 'wait-for-any'
    : s.k === 'ask' && s.ms === null
      ? 'wait'
      : suspendReasons[s.k];
const location = (at: CodePosition): Location => ({
  unit: at.unit,
  line: at.line,
  col: at.col,
  handler: at.handler,
  pc: at.pc,
});
// A `Fail` as the Trace's `fail` line writes it: `{}` for what isn't a Script error.
/** A restored Request's future, which the old Group's Host held. */
/** A `settle` Host input's Trace line. */
const settleLine = (id: string, settlement: Settlement) =>
  recordLine(
    'settle',
    [id],
    [
      [
        'how',
        'answer' in settlement
          ? 'answer'
          : 'fail' in settlement
            ? 'fail'
            : 'reissue' in settlement
              ? 'reissue'
              : 'adopt',
      ],
      ['value', 'answer' in settlement ? traceValue(settlement.answer) : null],
      [
        'error',
        'fail' in settlement ? traceValue(failMap(settlement.fail)) : null,
      ],
    ],
    true,
  );

const failMap = (error: HostScriptError | null): Value =>
  error
    ? map([
        ['code', text(error.code)],
        ...(error.message
          ? [['message', text(error.message)] as [string, Value]]
          : []),
        ...(Value.isValue(error.data) && error.data.kind === 'map'
          ? error.data.entries()
          : []),
      ])
    : map([]);

const endReason = (outcome: Outcome): string => {
  switch (outcome.kind) {
    case 'completed':
      return outcome.veto ? 'veto' : outcome.passed ? 'pass' : 'return';
    case 'errored':
      return 'error';
    case 'limit fault':
      return 'fault';
    case 'unhandled':
      return 'unhandled';
    case 'dropped':
      return 'dropped';
    case 'cancelled':
      return 'cancel';
    case 'effect failed':
      return 'effect-failed';
  }
};

const byName = (a: { name: string }, b: { name: string }) =>
  compareNames(a.name, b.name);
const validOverride = (name: string, value: unknown, cap: number): boolean =>
  overridable.has(name) &&
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= cap;

const messageFields = (m: Message): [string, string | null][] => {
  const limits = Object.entries(m.limits ?? {});
  return [
    ['message', m.name],
    ['args', m.args?.length ? traceValue(listValues(m.args)) : null],
    [
      'limits',
      limits.length
        ? `{${limits.map(([k, v]) => `${k}: ${v}`).join(', ')}}`
        : null,
    ],
  ];
};

// One Run through every case of `Run.fastSteps`, and the ways each leaves it
// for the general step, once per process. JavaScriptCore compiles `fastSteps`
// from the cases it has seen run; a case first reached later sends its compiled
// code back to the slowest tier, where a long-running Host can then stay
// (#1939). The Run is the Core's own: no Host sees it.
const fastStepsPrimer = `function weigh v
  if v > 2 then return v * 2
  return v
end weigh

on tick state
  if state's x < 100 then
    put state's x + 1 into state's x
  end if
  return state
end tick

on run n
  put {x: 0} into state
  put [] into items
  put "" into word
  put 0 into j
  repeat for each i in 1..n
    put tick(state) into state
    put i after items
    put "x" after word
    put weigh(i) into state's y
    put i - 1 into j
    put i = 2 into flag
    if flag then add 1 to j
  end repeat
  repeat for each v in items
    add weigh(v) * 3 to j
  end repeat
  add 0.5 to j
  put 9007199254740990 * 9007199254740990 into big
  return [state, word, j, big]
end run`;
let fastStepsPrimed = false;
const onJavaScriptCore =
  typeof (globalThis as { process?: { versions?: { bun?: string } } }).process
    ?.versions?.bun === 'string' ||
  (typeof navigator === 'object' &&
    /AppleWebKit/.test(navigator.userAgent) &&
    !/Chrome|Chromium|Edg\//.test(navigator.userAgent));
const primeFastSteps = () => {
  // V8 gains nothing from it, and its mixed profile slows V8's simplest loops.
  if (fastStepsPrimed || !onJavaScriptCore) {
    return;
  }
  fastStepsPrimed = true;
  const group = new TsGroup({ name: 'fast-steps-primer' });
  group.load({ name: 'primer', source: fastStepsPrimer });
  group.script('primer')!.deliver({ args: [num(4)], name: 'run' });
  for (let i = 0; i < 100 && group.pump(0n, {}).state !== 'idle'; i++) {
    // Pump to idle.
  }
};

export const newGroup = (o: TsGroupOptions): TsGroup => {
  primeFastSteps();
  return new TsGroup(o);
};

const messageSize = (d: Delivery) =>
  partSize(
    'message',
    0,
    d.args.reduce((sum, v) => sum + sizeOf(v), 0) + (d.fn ? sizeOf(d.fn) : 0),
  );

export const restore = (bytes: Uint8Array, options: TsRestoreOptions) => {
  primeFastSteps();
  return TsGroup.restore(bytes, options);
};

/**
 * A Run's `mismatches`, built only for the Trace and charged to no one
 * (ADR 0172): each skipped named clause's reason, and for a Clause Shape,
 * what `explain` gives for its argument.
 */
const mismatchesValue = (mismatches: ClauseMismatch[]): Value =>
  listValues(
    mismatches.map(m => {
      const entries: [string, Value][] = [
        ['clause', num(m.clause)],
        ['reason', text(m.reason)],
      ];
      if (m.reason === 'shape') {
        entries.push(['argument', num(m.argument!)]);
        const shape = m.shape && decodeShape(m.shape).shape;
        if (shape) {
          const { diags } = shapeDiagnostics(m.value!, shape, false, 0);
          entries.push(['mismatches', listValues(diags.map(diagnosticRecord))]);
        }
      }
      return map(entries);
    }),
  );
