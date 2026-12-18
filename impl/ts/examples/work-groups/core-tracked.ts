// PROTOTYPE (#2609). The #2608 `WorkGroups` interface over a Core that keeps
// membership, cumulative Fuel and an optional shared pool itself. The Host
// keeps only policy and outcomes, which the Core does not retain.
import { createHash, randomUUID } from 'node:crypto';
import type {
  CarryOver,
  Core,
  Group,
  Library,
  LoadOptions,
  Message,
  PumpOptions,
  Report,
  RestoreOptions,
} from '../../src/index';
import type { TsGroup, WorkGroupView } from '../../src/group';
import {
  bypass,
  type CancelReason,
  type Checkpoint,
  type Handle,
  type Outcome,
  type Policy,
  type State,
  type Status,
  type WorkGroups,
} from './helper';

export type CorePolicy = Policy & {
  /** A strict shared pool the Core enforces before every charge. */
  ceiling?: number;
};

type Kept = {
  cancelled?: CancelReason;
  failed: boolean;
  outcomes: Outcome[];
  policy: {
    budget?: number;
    cancelSiblingsOnFailure?: boolean;
    deadline?: string;
  };
};
type HostRecord = {
  bytes: string;
  format: 'core-work-groups-v1';
  kept: Record<string, Kept>;
  rootCounts: Record<string, { live: number; queued: number }>;
};

const failing = new Set(['errored', 'limit fault', 'effect failed']);
const sha256 = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');
const sorted = (ids: Iterable<string>) =>
  [...ids].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));

type ProtoGroup = Group &
  Pick<
    TsGroup,
    | 'cancelWorkGroup'
    | 'closeWorkGroup'
    | 'openWorkGroup'
    | 'releaseWorkGroup'
    | 'workGroups'
  >;

export class CoreDriver implements WorkGroups {
  readonly timeline = randomUUID();
  /** Core tracking detects no gaps of its own; outcomes can still be lost. */
  readonly gaps: string[] = [];
  private readonly kept = new Map<string, Kept>();
  private readonly rootCounts = new Map<
    string,
    { live: number; queued: number }
  >();

  private constructor(
    private readonly group: ProtoGroup,
    record?: HostRecord,
  ) {
    for (const [label, k] of Object.entries(record?.kept ?? {})) {
      this.kept.set(label, k);
    }
    for (const [root, c] of Object.entries(record?.rootCounts ?? {})) {
      this.rootCounts.set(root, c);
    }
  }

  static create(group: Group) {
    return new CoreDriver(group as ProtoGroup);
  }

  static restore(
    core: Core,
    checkpoint: Checkpoint,
    options: Omit<RestoreOptions, 'onMismatch'>,
  ) {
    const record = JSON.parse(checkpoint.record) as HostRecord;
    if (record.bytes !== sha256(checkpoint.bytes)) {
      throw new Error('checkpoint mismatch');
    }
    const { group, result } = core.restore(checkpoint.bytes, {
      ...options,
      onMismatch: 'reject',
    });
    const driver = new CoreDriver(group as ProtoGroup, record);
    driver.observe(result.reports);
    return driver;
  }

  get [bypass](): Group {
    return this.group;
  }

  private view(handle: Handle): WorkGroupView {
    if (handle.timeline !== this.timeline) {
      throw new Error('stale Work Group handle');
    }
    const v = this.group.workGroups().find(g => g.label === handle.label);
    if (!v) {
      throw new Error(`unknown Work Group ${handle.label}`);
    }
    return v;
  }

  private label(handle: Handle | null) {
    if (!handle) {
      return undefined;
    }
    this.view(handle);
    return handle.label;
  }

  open(label: string, policy: CorePolicy = {}) {
    this.group.openWorkGroup(label, { ceiling: policy.ceiling });
    this.kept.set(label, {
      failed: false,
      outcomes: [],
      policy: {
        budget: policy.budget,
        cancelSiblingsOnFailure: policy.cancelSiblingsOnFailure,
        deadline: policy.deadline?.toString(),
      },
    });
    return { label, timeline: this.timeline };
  }

  find(label: string) {
    return this.group.workGroups().some(g => g.label === label)
      ? { label, timeline: this.timeline }
      : undefined;
  }

  close(handle: Handle) {
    this.view(handle);
    this.group.closeWorkGroup(handle.label);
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

  private admitted(handle: Handle | null, m: Message): Message {
    const workGroup = this.label(handle);
    return workGroup === undefined ? m : { ...m, workGroup };
  }

  deliver(handle: Handle | null, script: string, m: Message) {
    return this.script(script).deliver(this.admitted(handle, m));
  }

  request(handle: Handle | null, script: string, m: Message) {
    return this.script(script).request(this.admitted(handle, m));
  }

  broadcast(handle: Handle | null, m: Message) {
    return this.group.broadcast(this.admitted(handle, m));
  }

  private observe(reports: readonly Report[]) {
    // The tail follows the lifecycle reports, so read labels first.
    const runLabel = new Map<string, string>();
    const rootLabel = new Map<string, string>();
    for (const r of reports) {
      if (r.kind === 'run accounting' || r.kind === 'causal work') {
        const label = (r as { workGroup?: string }).workGroup;
        if (label !== undefined) {
          rootLabel.set(r.rootDelivery, label);
          if (r.kind === 'run accounting') {
            runLabel.set(r.run, label);
          }
        }
      }
      if (r.kind === 'causal work') {
        if (r.liveRuns || r.queuedMessages) {
          this.rootCounts.set(r.rootDelivery, {
            live: r.liveRuns,
            queued: r.queuedMessages,
          });
        } else {
          this.rootCounts.delete(r.rootDelivery);
        }
      }
    }
    for (const r of reports) {
      if (r.kind !== 'run end' && r.kind !== 'run discarded') {
        continue;
      }
      const label =
        (r.run && runLabel.get(r.run)) ??
        (r.kind === 'run end' && r.delivery
          ? rootLabel.get(r.delivery)
          : undefined) ??
        (r.kind === 'run discarded'
          ? rootLabel.get(r.rootDelivery)
          : undefined);
      const k = label === undefined ? undefined : this.kept.get(label);
      if (!k) {
        continue;
      }
      if (r.kind === 'run discarded') {
        k.outcomes.push({
          admitted: !r.parentRun,
          outcome: `discarded: ${r.reason}`,
          root: r.rootDelivery,
          run: r.run,
        });
        continue;
      }
      const root = r.delivery ?? '?';
      k.outcomes.push({
        admitted: !!r.delivery,
        outcome: r.outcome,
        root,
        run: r.run ?? root,
      });
      k.failed ||= !!r.delivery && failing.has(r.outcome);
    }
  }

  status(handle: Handle): Status {
    const v = this.view(handle);
    const k = this.kept.get(handle.label)!;
    const outstanding = sorted([...v.active, ...v.broadcasts]);
    const counts = v.active.map(
      root => this.rootCounts.get(root) ?? { live: 0, queued: 1 },
    );
    const state: State = !v.closed
      ? 'open'
      : outstanding.length
        ? 'pending'
        : v.interrupted
          ? 'interrupted'
          : k.cancelled
            ? 'cancelled'
            : k.failed
              ? 'failed'
              : 'complete';
    return {
      ...(k.cancelled && { cancelled: k.cancelled }),
      exact: true,
      fuel: v.fuel,
      gaps: [],
      liveRuns: counts.reduce((n, c) => n + c.live, 0),
      over: Math.max(0, v.fuel - (k.policy.budget ?? Infinity)),
      outstanding,
      queuedMessages: counts.reduce((n, c) => n + c.queued, 0),
      state,
    };
  }

  outcomes(handle: Handle) {
    this.view(handle);
    return [...this.kept.get(handle.label)!.outcomes];
  }

  private sweep(label: string, reason: CancelReason) {
    const v = this.group.workGroups().find(g => g.label === label)!;
    const live = v.active.length + v.broadcasts.length > 0;
    const result = this.group.cancelWorkGroup(label);
    this.observe(result.reports);
    const k = this.kept.get(label)!;
    if (live) {
      k.cancelled ??= reason;
    }
    return result;
  }

  cancel(handle: Handle) {
    this.view(handle);
    return this.sweep(handle.label, 'host');
  }

  release(handle: Handle) {
    this.view(handle);
    this.group.releaseWorkGroup(handle.label);
    this.kept.delete(handle.label);
  }

  private enforce(now: bigint | undefined, nextDeadline?: bigint) {
    let next = nextDeadline;
    for (const v of this.group.workGroups()) {
      if (!v.active.length && !v.broadcasts.length) {
        continue;
      }
      const k = this.kept.get(v.label)!;
      const { budget, deadline, cancelSiblingsOnFailure } = k.policy;
      const reason: CancelReason | undefined =
        now !== undefined && deadline !== undefined && now >= BigInt(deadline)
          ? 'deadline'
          : budget !== undefined && v.fuel >= budget
            ? 'budget'
            : cancelSiblingsOnFailure && k.failed
              ? 'sibling failure'
              : undefined;
      if (reason) {
        next = this.sweep(v.label, reason).nextDeadline;
      }
    }
    return next;
  }

  pump(now: bigint, o?: PumpOptions) {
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
    const record: HostRecord = {
      bytes: sha256(bytes),
      format: 'core-work-groups-v1',
      kept: Object.fromEntries(this.kept),
      rootCounts: Object.fromEntries(this.rootCounts),
    };
    return { bytes, record: JSON.stringify(record) };
  }
}
