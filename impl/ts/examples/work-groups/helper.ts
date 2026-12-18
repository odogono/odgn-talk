// EXPERIMENTAL (#2608). A Host helper that tracks Work Groups from the
// reports one Script Group returns. It is not part of the published API.
//
// Exactness preconditions:
// 1. Every admission and every call that returns reports goes through the
//    helper. Pump, Reload, library replacement, cancellation and Restore
//    each hand their batch to the helper exactly once.
// 2. A checkpoint's record and bytes are saved and restored together.
// 3. Only full Restore is used. Partial and variables-only Restore can drop
//    Runs the record still counts.
//
// When a precondition fails visibly, the affected Work Groups lose `exact`
// and their Fuel becomes a partial total. Some losses are invisible: a lost
// batch in which every recipient of a drained Broadcast finished leaves the
// Broadcast looking undrained. `cancel` settles it by sweeping its id.
import { createHash, randomUUID } from 'node:crypto';
import type {
  CarryOver,
  Core,
  Group,
  Library,
  LoadOptions,
  Message,
  PumpOptions,
  PumpResult,
  Report,
  Requested,
  RestoreOptions,
} from '../../src/index';

export type Policy = {
  /** Fuel the group may spend before the helper cancels it between Pumps. */
  budget?: number;
  /** Cancel the rest of the group when an admitted Delivery's Run fails. */
  cancelSiblingsOnFailure?: boolean;
  /** The group is cancelled by any Pump at or after this time. */
  deadline?: bigint;
};

export type State =
  'open' | 'pending' | 'complete' | 'failed' | 'cancelled' | 'interrupted';

export type CancelReason = 'host' | 'deadline' | 'budget' | 'sibling failure';

export type Status = {
  cancelled?: CancelReason;
  /** False once a gap is detected. `fuel` is then a partial total. */
  exact: boolean;
  fuel: number;
  gaps: string[];
  liveRuns: number;
  /** Active roots and undrained Broadcasts. */
  outstanding: string[];
  /** Fuel spent beyond the budget, which the helper observes after a Pump. */
  over: number;
  queuedMessages: number;
  state: State;
};

export type Outcome = {
  /** True for a Run an admitted Delivery or Broadcast recipient started. */
  admitted: boolean;
  outcome: string;
  root: string;
  run: string;
};

/**
 * A Work Group on one Group timeline. Restore makes a new timeline, and each
 * `open` a new generation, so a handle kept past `release` cannot reach a
 * group reopened under the same label.
 */
export type Handle = {
  readonly generation: number;
  readonly label: string;
  readonly timeline: string;
};

export type Checkpoint = { bytes: Uint8Array; record: string };

/** What a caller relies on, independent of where accounting is stored. */
export type WorkGroups = {
  addLibrary(library: Library): void;
  broadcast(work: Handle | null, m: Message): string;
  cancel(work: Handle): { nextDeadline?: bigint; reports: Report[] };
  checkpoint(): Checkpoint;
  close(work: Handle): void;
  deliver(work: Handle | null, script: string, m: Message): string;
  find(label: string): Handle | undefined;
  load(o: LoadOptions): string;
  open(label: string, policy?: Policy): Handle;
  outcomes(work: Handle): Outcome[];
  pump(now: bigint, o?: PumpOptions): PumpResult;
  release(work: Handle): void;
  reload(script: string, source: string, carry: CarryOver): Report[];
  replaceLibrary(library: Library, carry: CarryOver): Report[];
  request(work: Handle | null, script: string, m: Message): Requested;
  status(work: Handle): Status;
};

/** Test-only access to the wrapped Group, to model a caller that bypasses the helper. */
export const bypass = Symbol('bypass the Work Group helper');

type Root = { live: number; queued: number };
type Work = {
  broadcasts: string[];
  cancelled?: CancelReason;
  closed: boolean;
  failed: boolean;
  fuel: Record<string, number>;
  gaps: string[];
  generation: number;
  interrupted: boolean;
  label: string;
  outcomes: Outcome[];
  policy: {
    budget?: number;
    cancelSiblingsOnFailure?: boolean;
    deadline?: string;
  };
  roots: Record<string, Root>;
};
type CheckpointRecord = {
  bytes: string;
  format: 'work-groups-v1';
  gaps: string[];
  /** Highest Run number seen per Script, to detect skipped batches. */
  lastRun: Record<string, number>;
  /**
   * Groups opened so far; the next `open` takes the next generation. Absent
   * from records written before generations, whose groups have none.
   */
  opened?: number;
  runRoot: Record<string, string>;
  ungrouped: { broadcasts: string[]; roots: string[] };
  works: Work[];
};

const failing = new Set(['errored', 'limit fault', 'effect failed']);
const sha256 = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');
const sorted = (ids: Iterable<string>) =>
  [...ids].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
const runNumber = (run: string) => {
  const slash = run.lastIndexOf('/r');
  return slash < 0
    ? undefined
    : { script: run.slice(0, slash), n: Number(run.slice(slash + 2)) };
};

const fresh = (): CheckpointRecord => ({
  bytes: '',
  format: 'work-groups-v1',
  gaps: [],
  lastRun: {},
  opened: 0,
  runRoot: {},
  ungrouped: { broadcasts: [], roots: [] },
  works: [],
});

export class Driver implements WorkGroups {
  readonly timeline = randomUUID();
  private readonly works = new Map<string, Work>();
  private readonly ungroupedRoots: Set<string>;
  private readonly ungroupedBroadcasts: Set<string>;
  private readonly runRoot: Map<string, string>;
  private readonly lastRun: Map<string, number>;
  private opened: number;
  /** Gaps no Work Group could be blamed for, such as a bypassed admission. */
  readonly gaps: string[];
  /** The group a sweep is ending, which owns any root it reveals. */
  private sweeping: Work | undefined;

  private constructor(
    private readonly group: Group,
    record: CheckpointRecord = fresh(),
  ) {
    for (const w of record.works) {
      this.works.set(w.label, w);
    }
    this.ungroupedRoots = new Set(record.ungrouped.roots);
    this.ungroupedBroadcasts = new Set(record.ungrouped.broadcasts);
    this.runRoot = new Map(Object.entries(record.runRoot));
    this.lastRun = new Map(Object.entries(record.lastRun));
    this.opened = record.opened ?? 0;
    this.gaps = record.gaps;
  }

  static create(group: Group) {
    return new Driver(group);
  }

  /**
   * Restores the Group and the record together. A checkpoint whose record
   * belongs to other bytes is refused before the Group is restored.
   */
  static restore(
    core: Core,
    checkpoint: Checkpoint,
    options: Omit<RestoreOptions, 'onMismatch'>,
  ) {
    const record = JSON.parse(checkpoint.record) as CheckpointRecord;
    if (record.format !== 'work-groups-v1') {
      throw new Error('unknown Work Group record');
    }
    if (record.bytes !== sha256(checkpoint.bytes)) {
      throw new Error('checkpoint mismatch');
    }
    const { group, result } = core.restore(checkpoint.bytes, {
      ...options,
      onMismatch: 'reject',
    });
    const driver = new Driver(group, record);
    driver.observe(result.reports);
    return driver;
  }

  get [bypass](): Group {
    return this.group;
  }

  private work(handle: Handle) {
    if (handle.timeline !== this.timeline) {
      throw new Error('stale Work Group handle');
    }
    const w = this.works.get(handle.label);
    if (!w) {
      throw new Error(`unknown Work Group ${handle.label}`);
    }
    if (w.generation !== handle.generation) {
      throw new Error('released Work Group handle');
    }
    return w;
  }

  private admit(handle: Handle | null) {
    if (!handle) {
      return undefined;
    }
    const w = this.work(handle);
    if (w.closed) {
      throw new Error('admission closed');
    }
    return w;
  }

  private handle(w: Work): Handle {
    return {
      generation: w.generation,
      label: w.label,
      timeline: this.timeline,
    };
  }

  open(label: string, policy: Policy = {}) {
    if (this.works.has(label)) {
      throw new Error(`Work Group ${label} already open`);
    }
    const w: Work = {
      broadcasts: [],
      closed: false,
      failed: false,
      fuel: {},
      gaps: [],
      generation: ++this.opened,
      interrupted: false,
      label,
      outcomes: [],
      policy: {
        budget: policy.budget,
        deadline: policy.deadline?.toString(),
        cancelSiblingsOnFailure: policy.cancelSiblingsOnFailure,
      },
      roots: {},
    };
    this.works.set(label, w);
    return this.handle(w);
  }

  find(label: string) {
    const w = this.works.get(label);
    return w ? this.handle(w) : undefined;
  }

  close(handle: Handle) {
    this.work(handle).closed = true;
  }

  load(o: LoadOptions) {
    return this.group.load(o).name;
  }

  addLibrary(library: Library) {
    this.group.addLibrary(library);
  }

  private script(name: string) {
    const s = this.group.script(name);
    if (!s) {
      throw new Error(`no Script ${name}`);
    }
    return s;
  }

  private addRoot(w: Work | undefined, id: string) {
    if (w) {
      w.roots[id] = { live: 0, queued: 1 };
    } else {
      this.ungroupedRoots.add(id);
    }
  }

  deliver(handle: Handle | null, script: string, m: Message) {
    const w = this.admit(handle);
    const id = this.script(script).deliver(m);
    this.addRoot(w, id);
    return id;
  }

  request(handle: Handle | null, script: string, m: Message) {
    const w = this.admit(handle);
    const requested = this.script(script).request(m);
    this.addRoot(w, requested.id);
    return requested;
  }

  broadcast(handle: Handle | null, m: Message) {
    const w = this.admit(handle);
    const id = this.group.broadcast(m);
    if (w) {
      w.broadcasts.push(id);
    } else {
      this.ungroupedBroadcasts.add(id);
    }
    return id;
  }

  private owner(root: string) {
    for (const w of this.works.values()) {
      if (root in w.roots) {
        return w;
      }
    }
    return undefined;
  }

  private gap(detail: string, blame: Iterable<Work>) {
    let blamed = false;
    for (const w of blame) {
      w.gaps.push(detail);
      blamed = true;
    }
    if (!blamed) {
      this.gaps.push(detail);
    }
  }

  private unfinished() {
    return [...this.works.values()].filter(w => this.outstanding(w).length);
  }

  /** Attributes a root that the helper did not admit and saw no drain for. */
  private unknownRoot(root: string) {
    if (this.sweeping) {
      this.sweeping.roots[root] = { live: 0, queued: 0 };
      this.gap(`recipient ${root} found by sweep`, [this.sweeping]);
      return this.sweeping;
    }
    // Only a group with an undrained Broadcast can own an unnamed recipient.
    const owners = [...this.works.values()].filter(w => w.broadcasts.length);
    this.gap(`unknown root ${root}`, owners);
    this.ungroupedRoots.add(root);
    return undefined;
  }

  private rootOwner(root: string) {
    const w = this.owner(root);
    if (w || this.ungroupedRoots.has(root)) {
      return w;
    }
    return this.unknownRoot(root);
  }

  private observe(reports: readonly Report[]) {
    for (const r of reports) {
      switch (r.kind) {
        case 'broadcast drained': {
          const w = [...this.works.values()].find(x =>
            x.broadcasts.includes(r.broadcast),
          );
          if (w) {
            w.broadcasts = w.broadcasts.filter(b => b !== r.broadcast);
          } else if (!this.ungroupedBroadcasts.delete(r.broadcast)) {
            this.gap(`unknown broadcast ${r.broadcast}`, []);
          }
          for (const root of r.recipients) {
            this.addRoot(w, root);
          }
          break;
        }
        case 'broadcast cancelled':
          for (const w of this.works.values()) {
            w.broadcasts = w.broadcasts.filter(b => b !== r.broadcast);
          }
          this.ungroupedBroadcasts.delete(r.broadcast);
          break;
        case 'run started': {
          this.rootOwner(r.rootDelivery);
          this.runRoot.set(r.run, r.rootDelivery);
          const id = runNumber(r.run);
          if (id) {
            const last = this.lastRun.get(id.script) ?? 0;
            if (id.n > last + 1) {
              this.gap(`missed Runs before ${r.run}`, this.unfinished());
            }
            this.lastRun.set(id.script, Math.max(last, id.n));
          }
          break;
        }
        case 'run accounting': {
          const w = this.rootOwner(r.rootDelivery);
          if (w) {
            w.fuel[r.run] = r.fuel;
            w.interrupted ||= r.state === 'discarded';
          }
          if (r.state !== 'live') {
            this.runRoot.delete(r.run);
          }
          break;
        }
        case 'causal work': {
          const w = this.rootOwner(r.rootDelivery);
          if (w) {
            w.roots[r.rootDelivery] = {
              live: r.liveRuns,
              queued: r.queuedMessages,
            };
            w.interrupted ||= r.discardedMessages > 0;
          } else if (!r.liveRuns && !r.queuedMessages) {
            this.ungroupedRoots.delete(r.rootDelivery);
          }
          break;
        }
        case 'run end': {
          const root = r.delivery ?? (r.run && this.runRoot.get(r.run));
          const w = root ? this.rootOwner(root) : this.sweeping;
          if (!w) {
            break;
          }
          w.outcomes.push({
            admitted: !!r.delivery,
            outcome: r.outcome,
            root: root || '?',
            run: r.run ?? root ?? '?',
          });
          // Only the admitted Delivery's own Run counts. A caught descendant
          // error leaves the caller free to recover.
          w.failed ||= !!r.delivery && failing.has(r.outcome);
          break;
        }
        case 'run discarded': {
          this.rootOwner(r.rootDelivery)?.outcomes.push({
            admitted: !r.parentRun,
            outcome: `discarded: ${r.reason}`,
            root: r.rootDelivery,
            run: r.run,
          });
          break;
        }
        default:
      }
    }
  }

  private outstanding(w: Work) {
    const active = Object.entries(w.roots)
      .filter(([, r]) => r.live || r.queued)
      .map(([id]) => id);
    return sorted([...active, ...w.broadcasts]);
  }

  private fuel(w: Work) {
    return Object.values(w.fuel).reduce((a, b) => a + b, 0);
  }

  status(handle: Handle): Status {
    const w = this.work(handle);
    const outstanding = this.outstanding(w);
    const roots = Object.values(w.roots);
    const fuel = this.fuel(w);
    const state: State = !w.closed
      ? 'open'
      : outstanding.length
        ? 'pending'
        : w.interrupted
          ? 'interrupted'
          : w.cancelled
            ? 'cancelled'
            : w.failed
              ? 'failed'
              : 'complete';
    return {
      ...(w.cancelled && { cancelled: w.cancelled }),
      exact: !w.gaps.length,
      fuel,
      gaps: [...w.gaps],
      liveRuns: roots.reduce((n, r) => n + r.live, 0),
      over: Math.max(0, fuel - (w.policy.budget ?? Infinity)),
      outstanding,
      queuedMessages: roots.reduce((n, r) => n + r.queued, 0),
      state,
    };
  }

  outcomes(handle: Handle) {
    return [...this.work(handle).outcomes];
  }

  private sweep(w: Work, reason: CancelReason) {
    // A group that already finished keeps its terminal state.
    const live = this.outstanding(w).length > 0;
    this.sweeping = w;
    try {
      // A refusal throws before the Core changes anything, so the group's
      // admission state stays as it was.
      const result = this.group.cancelCausalWork([
        ...Object.keys(w.roots),
        ...w.broadcasts,
      ]);
      this.observe(result.reports);
      w.closed = true;
      // The sweep ended everything these ids select, including recipients
      // of a Broadcast whose drain was never observed.
      if (w.broadcasts.length) {
        w.gaps.push(`swept undrained ${w.broadcasts.join(' ')}`);
        w.broadcasts = [];
      }
      for (const r of Object.values(w.roots)) {
        r.live = r.queued = 0;
      }
      if (live) {
        w.cancelled ??= reason;
      }
      return result;
    } finally {
      this.sweeping = undefined;
    }
  }

  cancel(handle: Handle) {
    return this.sweep(this.work(handle), 'host');
  }

  release(handle: Handle) {
    const { state } = this.status(handle);
    if (state === 'open' || state === 'pending') {
      throw new Error(`Work Group ${handle.label} is ${state}`);
    }
    this.works.delete(handle.label);
  }

  private enforce(now: bigint | undefined, nextDeadline?: bigint) {
    let next = nextDeadline;
    for (const w of this.works.values()) {
      if (!this.outstanding(w).length) {
        continue;
      }
      const { budget, deadline, cancelSiblingsOnFailure } = w.policy;
      const reason: CancelReason | undefined =
        now !== undefined && deadline !== undefined && now >= BigInt(deadline)
          ? 'deadline'
          : budget !== undefined && this.fuel(w) >= budget
            ? 'budget'
            : cancelSiblingsOnFailure && w.failed
              ? 'sibling failure'
              : undefined;
      if (reason) {
        next = this.sweep(w, reason).nextDeadline;
      }
    }
    return next;
  }

  pump(now: bigint, o?: PumpOptions) {
    // A deadline at `now` beats any answer the Pump would deliver.
    this.enforce(now);
    const result = this.group.pump(now, o);
    this.observe(result.reports);
    return { ...result, nextDeadline: this.enforce(now, result.nextDeadline) };
  }

  reload(script: string, source: string, carry: CarryOver) {
    const reports = this.script(script).reload(source, carry);
    this.observe(reports);
    this.enforce(undefined);
    return reports;
  }

  replaceLibrary(library: Library, carry: CarryOver) {
    const reports = this.group.replaceLibrary(library, carry);
    this.observe(reports);
    this.enforce(undefined);
    return reports;
  }

  checkpoint(): Checkpoint {
    const bytes = this.group.save();
    const record: CheckpointRecord = {
      bytes: sha256(bytes),
      format: 'work-groups-v1',
      gaps: this.gaps,
      lastRun: Object.fromEntries(this.lastRun),
      opened: this.opened,
      runRoot: Object.fromEntries(this.runRoot),
      ungrouped: {
        broadcasts: [...this.ungroupedBroadcasts],
        roots: [...this.ungroupedRoots],
      },
      works: [...this.works.values()],
    };
    return { bytes, record: JSON.stringify(record) };
  }
}
