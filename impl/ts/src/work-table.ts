// PROTOTYPE for #2609. Throwaway: it measures what a Core must retain to
// track Work Groups and enforce a shared Fuel pool. Names are placeholders.
import { HostError } from './errors';
import type { RunPool } from './machine';

/** Everything the Core keeps for one Work Group beyond its label. */
export type WorkRow = {
  /** Active roots only. A finished root leaves the set. */
  active: Set<string>;
  /** Admitted Broadcasts that have not drained. */
  broadcasts: Set<string>;
  ceiling?: number;
  closed: boolean;
  /** A lifecycle discarded a member Run or queued message. */
  interrupted: boolean;
  /** The running total: every member Run's Fuel, cleanup included. */
  spent: number;
};

export type WorkGroupsSave = {
  active: number[];
  broadcasts: number[];
  ceiling: number | undefined;
  closed: boolean;
  interrupted: boolean;
  label: string;
  spent: number;
}[];

const number = (id: string) => Number(id.slice(1));
const ascending = (ids: Iterable<string>) =>
  [...ids].map(number).sort((a, b) => a - b);

export class WorkTable {
  readonly groups = new Map<string, WorkRow>();
  /** Each active member root's label. */
  readonly rootGroup = new Map<string, string>();
  private readonly pools = new Map<string, RunPool>();

  open(label: string, ceiling?: number) {
    if (typeof label !== 'string' || !label || this.groups.has(label)) {
      throw new HostError('invalid value', `work group ${label} already open`);
    }
    if (ceiling !== undefined && !(Number.isInteger(ceiling) && ceiling >= 0)) {
      throw new HostError('invalid value', 'a ceiling is a whole Fuel amount');
    }
    this.groups.set(label, {
      active: new Set(),
      broadcasts: new Set(),
      closed: false,
      interrupted: false,
      spent: 0,
      ...(ceiling === undefined ? {} : { ceiling }),
    });
  }

  get(label: string): WorkRow {
    const row = this.groups.get(label);
    if (!row) {
      throw new HostError('invalid value', `unknown work group ${label}`);
    }
    return row;
  }

  /** Refuses an admission before it obtains a Delivery or Broadcast id. */
  admit(label: string | undefined) {
    if (label !== undefined && this.get(label).closed) {
      throw new HostError(
        'invalid value',
        `work group ${label}: admission closed`,
      );
    }
  }

  addRoot(label: string | undefined, root: string) {
    if (label === undefined) {
      return;
    }
    this.get(label).active.add(root);
    this.rootGroup.set(root, label);
  }

  rowOf(root: string) {
    const label = this.rootGroup.get(root);
    return label === undefined ? undefined : this.groups.get(label);
  }

  /** The pool a member Run draws on; one object per group. */
  pool(root: string): RunPool | undefined {
    const label = this.rootGroup.get(root);
    if (label === undefined) {
      return undefined;
    }
    let pool = this.pools.get(label);
    if (!pool) {
      const row = this.groups.get(label)!;
      pool = {
        left: () =>
          row.ceiling === undefined
            ? Infinity
            : Math.max(0, row.ceiling - row.spent),
        spend: fuel => {
          row.spent += fuel;
        },
      };
      this.pools.set(label, pool);
    }
    return pool;
  }

  interrupt(root: string) {
    const row = this.rowOf(root);
    if (row) {
      row.interrupted = true;
    }
  }

  finishRoot(root: string) {
    this.rowOf(root)?.active.delete(root);
    this.rootGroup.delete(root);
  }

  /** A finished, closed Work Group leaves no record behind. */
  release(label: string) {
    const row = this.get(label);
    if (!row.closed || row.active.size || row.broadcasts.size) {
      throw new HostError('invalid value', `work group ${label} is pending`);
    }
    this.groups.delete(label);
    this.pools.delete(label);
  }

  save(): WorkGroupsSave {
    return [...this.groups].map(([label, g]) => ({
      label,
      closed: g.closed,
      interrupted: g.interrupted,
      ceiling: g.ceiling,
      spent: g.spent,
      active: ascending(g.active),
      broadcasts: ascending(g.broadcasts),
    }));
  }

  restore(x: WorkGroupsSave) {
    for (const g of x) {
      this.groups.set(g.label, {
        closed: g.closed,
        interrupted: g.interrupted,
        spent: g.spent,
        active: new Set(g.active.map(n => 'd' + n)),
        broadcasts: new Set(g.broadcasts.map(n => 'b' + n)),
        ...(g.ceiling === undefined ? {} : { ceiling: g.ceiling }),
      });
      for (const n of g.active) {
        this.rootGroup.set('d' + n, g.label);
      }
    }
  }

  get empty() {
    return !this.groups.size;
  }
}
