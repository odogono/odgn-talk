// A research Host, deliberately outside the embedding API. One driver owns all
// admissions and consumes each worker's complete report batch exactly once.
import type {
  Core,
  Group,
  PumpOptions,
  Report,
  Requested,
} from '../../src/index';

type Policy = { budget?: number; deadline?: bigint; failFast?: boolean };

const open = (policy: Policy) => ({
  policy,
  closed: false,
  interrupted: false,
  swept: false,
  roots: new Map<string, { live: number; queued: number }>(),
  broadcasts: new Set<string>(),
  fuel: new Map<string, number>(),
  outcomes: new Map<string, string>(),
});

type Work = ReturnType<typeof open>;

// Only admit fresh inputs. A rejected or late call must leave no queued work.
export const admit = <T extends string | Requested>(
  work: Work,
  send: () => T,
): T => {
  if (work.closed) {
    throw new Error('admission closed');
  }
  const input = send();
  const id = typeof input === 'string' ? input : input.id;
  if (id.startsWith('b')) {
    work.broadcasts.add(id);
  } else {
    work.roots.set(id, { live: 0, queued: 1 });
  }
  return input;
};

export const status = (work: Work) => {
  const fuel = [...work.fuel.values()].reduce((a, b) => a + b, 0);
  const pending = [...work.roots.values()].some(r => r.live || r.queued);
  // A recipient's run end may name its Broadcast. It cannot tell us
  // whether another recipient is still queued or how many were selected.
  if (work.broadcasts.size) {
    return { state: 'uncertain', partialFuel: fuel } as const;
  }
  return {
    state: work.closed && !pending ? 'complete' : 'pending',
    fuel,
    over: Math.max(0, fuel - (work.policy.budget ?? Infinity)),
  } as const;
};

const observe = (work: Work, reports: Report[]) => {
  // The accounting tail identifies even a detached Run that both started
  // and ended in this call. Keep cumulative replacements, including discards.
  for (const r of reports) {
    if (r.kind === 'run accounting' && work.roots.has(r.rootDelivery)) {
      work.fuel.set(r.run, r.fuel);
      if (r.state === 'discarded') {
        work.interrupted = true;
      }
    }
    if (r.kind === 'causal work' && work.roots.has(r.rootDelivery)) {
      work.roots.set(r.rootDelivery, {
        live: r.liveRuns,
        queued: r.queuedMessages,
      });
      if (r.discardedMessages) {
        work.interrupted = true;
      }
    }
  }
  for (const r of reports) {
    if (r.kind === 'run end') {
      if (r.run && work.fuel.has(r.run)) {
        work.outcomes.set(r.run, r.outcome);
      } else if (!r.run && r.delivery && work.roots.has(r.delivery)) {
        work.outcomes.set(r.delivery, r.outcome);
      }
    }
    if (r.kind === 'run discarded' && work.roots.has(r.rootDelivery)) {
      work.outcomes.set(r.run, r.reason);
    }
    if (
      r.kind === 'broadcast cancelled' &&
      work.broadcasts.delete(r.broadcast)
    ) {
      work.outcomes.set(r.broadcast, 'cancelled');
    }
  }
};

export class Host {
  constructor(
    readonly group: Group,
    readonly works: Work[] = [],
  ) {}

  open(policy: Policy = {}) {
    const work = open(policy);
    this.works.push(work);
    return work;
  }

  observe(reports: Report[]) {
    for (const work of this.works) {
      observe(work, reports);
    }
  }

  cancel(work: Work) {
    if (!this.works.includes(work)) {
      throw new Error('different Group timeline');
    }
    work.closed = true;
    const result = this.group.cancelCausalWork([
      ...work.roots.keys(),
      ...work.broadcasts,
    ]);
    work.swept = true;
    this.observe(result.reports);
    return result;
  }

  pump(now: bigint, options?: PumpOptions) {
    for (const work of this.works) {
      const { deadline } = work.policy;
      if (
        !work.swept &&
        ((deadline !== undefined && now >= deadline) ||
          work.policy.budget === 0) &&
        status(work).state !== 'complete'
      ) {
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
    for (const work of this.works) {
      const { budget, failFast } = work.policy;
      const { fuel, state } = status(work);
      const failed =
        failFast &&
        [...work.outcomes.values()].some(outcome =>
          ['errored', 'limit fault', 'effect failed'].includes(outcome),
        );
      if (
        !work.swept &&
        state !== 'complete' &&
        (failed ||
          (budget !== undefined && fuel !== undefined && fuel >= budget))
      ) {
        nextDeadline = this.cancel(work).nextDeadline;
      }
    }
    // Keep the Pump's reports separate from the cancellation batches.
    return { reports, fuelUsed, nextDeadline };
  }

  save() {
    return { bytes: this.group.save(), works: structuredClone(this.works) };
  }

  static restore(core: Core, saved: ReturnType<Host['save']>) {
    const { group, result } = core.restore(saved.bytes, {
      name: 'restored',
      libraries: [],
      grants: () => undefined,
      resolve: () => undefined,
      onMismatch: 'reject',
    });
    const host = new Host(group, structuredClone(saved.works));
    host.observe(result.reports);
    return host;
  }
}
