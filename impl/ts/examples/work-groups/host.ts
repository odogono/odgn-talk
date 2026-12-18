// One driver owns admissions and consumes each worker's report batch once.
import type {
  Core,
  Group,
  Message,
  PumpOptions,
  Report,
} from '../../src/index';

type Policy = { budget?: number; deadline?: bigint; failFast?: boolean };

const accounting = () => ({
  fuel: new Map<string, number>(),
  outcomes: new Map<string, string>(),
  interrupted: false,
});

class WorkGroup {
  private sealed = false;
  swept = false;
  readonly roots = new Map<string, { live: number; queued: number }>();
  readonly broadcasts = new Set<string>();
  readonly totals = accounting();

  constructor(readonly policy: Policy) {}

  close() {
    this.sealed = true;
  }

  get closed() {
    return this.sealed;
  }
}

export const status = (work: WorkGroup) => {
  const fuel = [...work.totals.fuel.values()].reduce((a, b) => a + b, 0);
  const pending = [...work.roots.values()].some(r => r.live || r.queued);
  const terminal = work.totals.interrupted ? 'interrupted' : 'complete';
  // A successful sweep proves nothing survives, even if some recipients
  // were never identified. It cannot reconstruct their past Fuel.
  if (work.broadcasts.size) {
    return {
      state: work.swept ? terminal : 'uncertain',
      partialFuel: fuel,
    } as const;
  }
  return {
    state: work.closed && !pending ? terminal : 'pending',
    fuel,
    over: Math.max(0, fuel - (work.policy.budget ?? Infinity)),
  } as const;
};

export class Host {
  readonly workGroups: WorkGroup[] = [];
  private readonly cancelling = new Set<WorkGroup>();
  // A child can finish before its parent reveals the Broadcast id.
  private unattributed = new Map<string, ReturnType<typeof accounting>>();

  constructor(readonly group: Group) {}

  open(policy: Policy = {}) {
    const work = new WorkGroup(policy);
    this.workGroups.push(work);
    return work;
  }

  private checkTimeline(work: WorkGroup) {
    if (!this.workGroups.includes(work)) {
      throw new Error('different Group timeline');
    }
  }

  private checkAdmission(work: WorkGroup) {
    this.checkTimeline(work);
    if (work.closed || this.cancelling.has(work)) {
      throw new Error('admission closed');
    }
  }

  // Only the Host can register inputs. Each call obtains a fresh id from
  // this timeline, so a caller cannot attach a previous id to a second group.
  deliver(work: WorkGroup, script: string, message: Message) {
    this.checkAdmission(work);
    const id = this.group.script(script)!.deliver(message);
    work.roots.set(id, { live: 0, queued: 1 });
    return id;
  }

  request(work: WorkGroup, script: string, message: Message) {
    this.checkAdmission(work);
    const request = this.group.script(script)!.request(message);
    work.roots.set(request.id, { live: 0, queued: 1 });
    return request;
  }

  broadcast(work: WorkGroup, message: Message) {
    this.checkAdmission(work);
    const id = this.group.broadcast(message);
    work.broadcasts.add(id);
    return id;
  }

  observe(reports: Report[]) {
    for (const r of reports) {
      if (r.kind === 'broadcast cancelled') {
        for (const work of this.workGroups) {
          if (work.broadcasts.delete(r.broadcast)) {
            work.totals.outcomes.set(r.broadcast, 'cancelled');
          }
        }
      }
      if (r.kind !== 'run end' || !r.broadcast || !r.delivery) {
        continue;
      }
      const { broadcast } = r;
      const work = this.workGroups.find(w => w.broadcasts.has(broadcast));
      if (!work) {
        continue;
      }
      work.roots.set(r.delivery, { live: 0, queued: 0 });
      const prior = this.unattributed.get(r.delivery);
      if (prior) {
        for (const [run, fuel] of prior.fuel) {
          work.totals.fuel.set(run, fuel);
        }
        for (const [run, outcome] of prior.outcomes) {
          work.totals.outcomes.set(run, outcome);
        }
        work.totals.interrupted ||= prior.interrupted;
        this.unattributed.delete(r.delivery);
      }
    }

    const unknown = this.workGroups.some(w => w.broadcasts.size && !w.swept);
    const byRun = new Map<string, ReturnType<typeof accounting>>();
    // Read the accounting tail first to attribute same-call terminal reports.
    for (const r of reports) {
      if (r.kind !== 'run accounting' && r.kind !== 'causal work') {
        continue;
      }
      const work = this.workGroups.find(w => w.roots.has(r.rootDelivery));
      let totals = work?.totals;
      if (!totals) {
        if (!unknown) {
          continue;
        }
        totals = this.unattributed.get(r.rootDelivery) ?? accounting();
        this.unattributed.set(r.rootDelivery, totals);
      }
      if (r.kind === 'run accounting') {
        byRun.set(r.run, totals);
        totals.fuel.set(r.run, r.fuel);
        totals.interrupted ||= r.state === 'discarded';
      } else {
        work?.roots.set(r.rootDelivery, {
          live: r.liveRuns,
          queued: r.queuedMessages,
        });
        totals.interrupted ||= r.discardedMessages > 0;
        if (!r.liveRuns && !r.queuedMessages) {
          this.unattributed.delete(r.rootDelivery);
        }
      }
    }
    for (const r of reports) {
      if (r.kind === 'run end' && r.run) {
        byRun.get(r.run)?.outcomes.set(r.run, r.outcome);
      } else if (r.kind === 'run end' && r.delivery) {
        const { delivery } = r;
        const work = this.workGroups.find(w => w.roots.has(delivery));
        work?.totals.outcomes.set(delivery, r.outcome);
      } else if (r.kind === 'run discarded') {
        byRun.get(r.run)?.outcomes.set(r.run, r.reason);
      }
    }
    if (!unknown) {
      this.unattributed.clear();
    }
  }

  cancel(work: WorkGroup) {
    this.checkTimeline(work);
    if (this.cancelling.has(work)) {
      throw new Error('cancellation in progress');
    }
    // Block callback admissions during the sweep. A refusal leaves the
    // previous admission state intact.
    this.cancelling.add(work);
    try {
      const result = this.group.cancelCausalWork([
        ...work.roots.keys(),
        ...work.broadcasts,
      ]);
      work.close();
      work.swept = true;
      this.observe(result.reports);
      return result;
    } finally {
      this.cancelling.delete(work);
    }
  }

  pump(now: bigint, options?: PumpOptions) {
    for (const work of this.workGroups) {
      const { deadline, budget } = work.policy;
      const { state } = status(work);
      const expired = deadline !== undefined && now >= deadline;
      const zero = budget === 0 && state === 'pending' && work.roots.size > 0;
      if ((state === 'pending' || state === 'uncertain') && (expired || zero)) {
        this.cancel(work);
      }
    }
    const {
      reports,
      fuelUsed,
      nextDeadline: afterPump,
    } = this.group.pump(now, options);
    this.observe(reports);
    let nextDeadline = afterPump;
    for (const work of this.workGroups) {
      const { budget, failFast } = work.policy;
      const { fuel, state } = status(work);
      if (state !== 'pending' && state !== 'uncertain') {
        continue;
      }
      const failed =
        failFast &&
        [...work.totals.outcomes.values()].some(outcome =>
          ['errored', 'limit fault', 'effect failed'].includes(outcome),
        );
      const spent =
        work.roots.size > 0 &&
        budget !== undefined &&
        fuel !== undefined &&
        fuel >= budget;
      if (failed || spent) {
        nextDeadline = this.cancel(work).nextDeadline;
      }
    }
    return { reports, fuelUsed, nextDeadline };
  }

  save() {
    const { workGroups, unattributed } = this;
    return {
      bytes: this.group.save(),
      state: structuredClone({ workGroups, unattributed }),
    };
  }

  static restore(core: Core, saved: ReturnType<Host['save']>) {
    const { group, result } = core.restore(saved.bytes, {
      name: 'restored',
      libraries: [],
      grants: () => undefined,
      resolve: () => undefined,
      onMismatch: 'reject',
    });
    const host = new Host(group);
    const { workGroups, unattributed } = structuredClone(saved.state);
    for (const work of workGroups) {
      host.workGroups.push(Object.assign(new WorkGroup(work.policy), work));
    }
    host.unattributed = unattributed;
    host.observe(result.reports);
    return host;
  }
}
