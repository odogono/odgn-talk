import type { BroadcastAncestry } from './save-records';
import type { Value } from './values';
import { senderRun } from './call-id';

export type RunAncestry = {
  parentCall?: string;
  parentRun?: string;
  rootDelivery: string;
};
/**
 * Copies `a` onto `into` in `RunAncestry` key order. Run reports are built
 * once per turn, so they assign fields rather than spread them (#2235).
 */
export const putAncestry = (
  into: Partial<RunAncestry>,
  a: RunAncestry,
): void => {
  into.rootDelivery = a.rootDelivery;
  if (a.parentRun !== undefined) {
    into.parentRun = a.parentRun;
  }
  if (a.parentCall !== undefined) {
    into.parentCall = a.parentCall;
  }
};
export type RunStarted = RunAncestry & {
  args: Value[];
  delivery?: string;
  fn?: Value;
  kind: 'run started';
  run: string;
  script: string;
  selector?: string;
};
export type RunDiscarded = RunAncestry & {
  kind: 'run discarded';
  reason: string;
  run: string;
  script: string;
};
export type RunAccounting = RunAncestry & {
  fuel: number;
  kind: 'run accounting';
  run: string;
  script: string;
  state: 'live' | 'terminal' | 'discarded';
};
/** A new live Run's accounting row report, which the Group owns. */
export const accountingReport = (
  a: RunAncestry,
  script: string,
  run: string,
  fuel: number,
): RunAccounting => {
  const r: Partial<RunAccounting> = { kind: 'run accounting' };
  putAncestry(r, a);
  r.script = script;
  r.run = run;
  r.fuel = fuel;
  r.state = 'live';
  return r as RunAccounting;
};
export type CausalWork = {
  discardedMessages: number;
  kind: 'causal work';
  liveRuns: number;
  queuedMessages: number;
  rootDelivery: string;
};
export type AccountingReport =
  RunStarted | RunDiscarded | RunAccounting | CausalWork;

/**
 * What the table needs of a Delivery to place it in a root's work: a Host
 * Delivery's id starts a root, and a Script's message inherits its sending
 * Run's. The ancestry is cached on the Delivery once known.
 */
export type AccountedDelivery = {
  ancestry?: RunAncestry;
  from: string | null;
  id: string | null;
  reply: string | null;
};

/** What a `run started` report names of the Delivery that started a Run. */
export type StartedDelivery = AccountedDelivery & {
  args: Value[];
  fn?: Value;
  message: string;
};

/**
 * The Group's live work at one moment, which only the Group can see: each
 * live Run's Fuel so far, by Run id, and each root's queued messages.
 */
export type AccountingCensus = {
  fuel: ReadonlyMap<string, number>;
  queued: ReadonlyMap<string, number>;
};

/** What a save holds of the table, beside each Run's own row. */
export type AccountingSave = {
  /** The roots whose work changed since the last accounting tail. */
  changedRoots: number[];
  /** Each root's discarded messages, for the Group's lifetime, by root. */
  discards: { discarded: number; root: number }[];
  runOrder: number;
};

type RunRow = { order: number; report: RunAccounting; reportedFuel?: number };

// A root Delivery's id is `d` and its number.
const rootNumber = (root: string) => Number(root.slice(1));
const sorted = (ids: Set<string>) =>
  [...ids].map(rootNumber).sort((a, b) => a - b);

/**
 * Each Run's accounting row and each root's causal work (ADR 0065, ADR 0066):
 * what has been reported, what changed since, and the accounting tail that
 * reports the change. The Group tells it when Runs start and end and when
 * queued messages are dropped, and gives it a census of live work.
 */
export class RunAccountingTable {
  readonly broadcasts = new Map<string, string>();
  private readonly uncertain = new Set<string>();
  private readonly complete = new Set<string>();
  private legacyCeiling = 0;
  saveBroadcasts() {
    return {
      associations: [...this.broadcasts]
        .map(([root, b]) => ({
          root: rootNumber(root),
          broadcast: rootNumber(b),
        }))
        .sort((a, b) => a.root - b.root),
      ceiling: this.legacyCeiling,
      complete: sorted(this.complete),
      uncertain: sorted(this.uncertain),
    };
  }
  restoreBroadcasts(x: BroadcastAncestry) {
    this.legacyCeiling = x.ceiling;
    for (const { root, broadcast } of x.associations) {
      this.broadcasts.set('d' + root, 'b' + broadcast);
    }
    for (const b of x.complete) {
      this.complete.add('b' + b);
    }
    for (const d of x.uncertain) {
      this.uncertain.add('d' + d);
    }
  }

  ambiguous(id: string) {
    return (
      this.uncertain.size > 0 &&
      id.startsWith('b') &&
      Number(id.slice(1)) <= this.legacyCeiling &&
      !this.complete.has(id)
    );
  }

  /** The Runs started so far, which orders their rows. */
  private next = 0;
  private runs = new Map<string, RunRow>();
  /** Each active root's last-reported counts, as `counts` keys them. */
  private roots = new Map<string, { reported?: string }>();
  /** Each root's discarded messages, for the Group's lifetime. */
  private discards = new Map<number, number>();
  /** A restored save's changed roots, which a save writes until the next tail. */
  private kept: number[] = [];

  /**
   * The Delivery's ancestry, which makes its root active: its own id for a
   * Host Delivery, else its sending Run's root.
   */
  ancestryOf(d: AccountedDelivery): RunAncestry {
    if (!d.ancestry) {
      if (d.id) {
        d.ancestry = { rootDelivery: d.id };
      } else {
        const parentRun = senderRun(d.from!);
        const parent = this.runs.get(parentRun);
        if (!parent) {
          throw new Error(`missing accounting parent ${parentRun}`);
        }
        d.ancestry = d.reply
          ? {
              rootDelivery: parent.report.rootDelivery,
              parentRun,
              parentCall: d.reply,
            }
          : { rootDelivery: parent.report.rootDelivery, parentRun };
      }
    }
    if (!this.roots.has(d.ancestry.rootDelivery)) {
      this.roots.set(d.ancestry.rootDelivery, {});
    }
    return d.ancestry;
  }

  /** A Run dispatched: its live row, and its `run started` report. */
  startRun(
    d: StartedDelivery,
    script: string,
    run: string,
    fuel: number,
  ): RunStarted {
    const ancestry = this.ancestryOf(d);
    this.runs.set(run, {
      order: ++this.next,
      report: accountingReport(ancestry, script, run, fuel),
    });
    // Assigned in the report's key order rather than spread (#2235).
    const started: Partial<RunStarted> = { kind: 'run started' };
    putAncestry(started, ancestry);
    started.script = script;
    started.run = run;
    if (d.id) {
      started.delivery = d.id;
    }
    if (d.fn) {
      started.fn = d.fn;
    } else {
      started.selector = d.message;
    }
    started.args = d.args.slice();
    return started as RunStarted;
  }

  /**
   * A live Run ended with its final Fuel, which its next accounting row
   * reports. A discarded Run returns its `run discarded` report; a Run
   * already ended returns nothing.
   */
  endRun(
    d: AccountedDelivery,
    run: string,
    fuel: number,
    state: 'terminal' | 'discarded',
    reason?: string,
  ): RunDiscarded | undefined {
    const row = this.runs.get(run)!;
    if (row.report.state !== 'live') {
      return undefined;
    }
    row.report.fuel = fuel;
    row.report.state = state;
    if (state !== 'discarded') {
      return undefined;
    }
    const discarded: Partial<RunDiscarded> = { kind: 'run discarded' };
    putAncestry(discarded, this.ancestryOf(d));
    discarded.script = row.report.script;
    discarded.run = run;
    discarded.reason = reason!;
    return discarded as RunDiscarded;
  }

  /** A queued message a lifecycle dropped, counted against its root. */
  dropDelivery(d: AccountedDelivery): void {
    const root = rootNumber(this.ancestryOf(d).rootDelivery);
    this.discards.set(root, (this.discards.get(root) ?? 0) + 1);
  }

  /**
   * The accounting tail (chapter 9, Run accounting): a row for every Run
   * started, charged, ended or discarded since the last tail, in the order
   * Runs started, then the causal work of every changed root, in root order.
   * Ended rows and finished roots go.
   */
  flush(census: AccountingCensus): AccountingReport[] {
    const reports: AccountingReport[] = [];
    this.kept = [];
    // Counted before ended rows go, since an ended Run changes its root.
    const roots = this.rootWork(census);
    for (const [id, row] of [...this.runs].sort(
      (a, b) => a[1].order - b[1].order,
    )) {
      const r = row.report;
      if (r.state !== 'live') {
        // The row goes now and is never written again, so the Host can own
        // its report without a copy.
        reports.push(r);
        this.runs.delete(id);
        continue;
      }
      r.fuel = census.fuel.get(id) ?? r.fuel;
      if (row.reportedFuel !== r.fuel) {
        reports.push({ ...r });
      }
      row.reportedFuel = r.fuel;
    }
    for (const { row, work, key, changed } of roots) {
      if (changed) {
        reports.push(work);
      }
      row.reported = key;
      if (!work.liveRuns && !work.queuedMessages) {
        this.roots.delete(work.rootDelivery);
        this.broadcasts.delete(work.rootDelivery);
        if (this.uncertain.delete(work.rootDelivery) && !this.uncertain.size) {
          this.legacyCeiling = 0;
          this.complete.clear();
        }
      }
    }
    return reports;
  }

  /**
   * What a save holds: the roots the next accounting tail would report,
   * with a restored save's kept roots, which it won't, by number.
   */
  changedRoots(census: AccountingCensus): number[] {
    const changed = new Set(this.kept);
    for (const x of this.rootWork(census)) {
      if (x.changed) {
        changed.add(rootNumber(x.work.rootDelivery));
      }
    }
    return [...changed].sort((a, b) => a - b);
  }

  exportSave(census: AccountingCensus): AccountingSave {
    return {
      runOrder: this.next,
      discards: [...this.discards]
        .sort(([a], [b]) => a - b)
        .map(([root, discarded]) => ({ root, discarded })),
      changedRoots: this.changedRoots(census),
    };
  }

  /** A save's place in Run order, and its roots' discards. */
  importSave(save: Omit<AccountingSave, 'changedRoots'>): void {
    this.next = save.runOrder;
    for (const d of save.discards) {
      this.discards.set(d.root, d.discarded);
    }
  }

  /**
   * After the Restore baseline, the saved changed roots, which a save writes
   * again until the next tail, so a save of the restored Group equals the
   * save it came from. The baseline reported them, so the tail doesn't
   * report them again (chapter 10, #2582).
   */
  keepChanged(roots: readonly number[]): void {
    this.kept = roots.slice();
  }

  /** A saved live Run's row, at its saved place in Run order. */
  restoreRun(
    d: AccountedDelivery,
    script: string,
    run: string,
    order: number,
    fuel: number,
  ): void {
    this.runs.set(run, {
      order,
      report: accountingReport(this.ancestryOf(d), script, run, fuel),
    });
  }

  /** After a restore, the next tail reports every live Run and root afresh. */
  resetReported(): void {
    for (const row of this.runs.values()) {
      delete row.reportedFuel;
    }
    for (const row of this.roots.values()) {
      delete row.reported;
    }
  }

  /** A Run's place in Run order and its last-reported Fuel, as saved. */
  savedRow(run: string): { order: number; reportedFuel?: number } | undefined {
    const row = this.runs.get(run);
    return row && { order: row.order, reportedFuel: row.reportedFuel };
  }

  /**
   * Each active root's Causal Work, in root order, with the key that records
   * its counts and whether the next tail reports it: its counts differ from
   * the last reported, or one of its Runs ended or was charged since.
   */
  private rootWork(census: AccountingCensus) {
    const live = new Map<string, number>();
    const touched = new Set<string>();
    for (const [id, { report: r, reportedFuel }] of this.runs) {
      if (r.state !== 'live') {
        touched.add(r.rootDelivery);
        continue;
      }
      live.set(r.rootDelivery, (live.get(r.rootDelivery) ?? 0) + 1);
      if (reportedFuel !== (census.fuel.get(id) ?? r.fuel)) {
        touched.add(r.rootDelivery);
      }
    }
    return [...this.roots]
      .sort((a, b) => rootNumber(a[0]) - rootNumber(b[0]))
      .map(([root, row]) => {
        const work: CausalWork = {
          kind: 'causal work',
          rootDelivery: root,
          liveRuns: live.get(root) ?? 0,
          queuedMessages: census.queued.get(root) ?? 0,
          discardedMessages: this.discards.get(rootNumber(root)) ?? 0,
        };
        const key = `${work.liveRuns}/${work.queuedMessages}/${work.discardedMessages}`;
        return {
          row,
          work,
          key,
          changed: touched.has(root) || row.reported !== key,
        };
      });
  }
}
