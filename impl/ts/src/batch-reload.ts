// Coordination state belongs to a live Group only. A plan never pins compiled
// staging, and the handle a caller keeps after abort does not retain it either.
import { HostError } from './errors';
import { Value, displayText } from './values';
import { compareText } from './text';
import { recordLine } from './trace';
import type { Review, Replacement } from './reload-review';
import type {
  ReloadAttempt,
  ReloadCandidate,
  ReloadFinding,
  ReloadPlan,
  ReloadPreflight,
  ReloadPreparation,
  PreparedReload,
  AbortedReload,
  PublishedReload,
} from './reload-types';

type Plan = {
  candidates: ReloadCandidate[];
  identities: Review['identities'];
  warnings: Map<string, number>;
};
type Reservation = {
  id: string;
  install: () => void;
  outcome: PublishedReload;
  plan: ReloadPlan;
};

// The records are freshly constructed, with no Host-owned objects. Values
// themselves already have value semantics, including opaque Function Values.
const immutable = <T>(item: T): T => {
  if (item && typeof item === 'object' && !Value.isValue(item)) {
    for (const child of Object.values(item)) {
      immutable(child);
    }
    Object.freeze(item);
  }
  return item;
};
const warningCounts = (findings: ReloadFinding[]) => {
  const counts = new Map<string, number>();
  for (const finding of findings) {
    if (finding.severity === 'warning') {
      // Queue movement alone does not change a Delivery's review identity.
      const key = JSON.stringify(finding, (field, value) =>
        field === 'queue' || field === 'range' ? undefined : value,
      );
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
};
const refused = (review: Review) =>
  review.findings.some(f => f.severity === 'refusal');

export type Publication = {
  grants: string[];
  replacement: Replacement;
  stopped: string;
};
const publication = (replacements: Replacement[]) => {
  const scripts = replacements.map(replacement => ({
    replacement,
    grants: [...replacement.s.grants.keys()].sort(compareText),
    stopped: recordLine(
      'stopped',
      [replacement.s.name],
      [['reason', '"reload"']],
    ),
  }));
  const entries = replacements.map(
    ({ s, units, identity }) =>
      '[' +
      [s.name, units[0]!.source, identity].map(displayText).join(', ') +
      ']',
  );
  const line = recordLine(
    'batch-reload',
    [],
    [['scripts', '[' + entries.join(', ') + ']']],
    true,
  );
  return { scripts, line };
};
const aborted: AbortedReload = Object.freeze({ status: 'aborted' });

export class BatchReload {
  private readonly plans = new WeakMap<ReloadPlan, Plan>();
  // A null entry is a retired id, with no references to the old result.
  private readonly attempts = new Map<string, ReloadAttempt | null>();
  private active?: Reservation;
  get reserved() {
    return this.active !== undefined;
  }

  constructor(
    private readonly review: (
      candidates: ReloadCandidate[],
      previous?: Review['identities'],
    ) => Review,
    private readonly stage: (
      scripts: Publication[],
      line: string,
    ) => () => void,
    private readonly worker: () => void,
    private readonly pause: () => void,
    private readonly resume: () => void,
  ) {}

  preflight(input: readonly ReloadCandidate[]): ReloadPreflight {
    if (!Array.isArray(input)) {
      throw new HostError('invalid value');
    }
    const candidates = input.map(candidate => {
      if (!candidate) {
        throw new HostError('invalid value');
      }
      return { name: candidate.name, source: candidate.source };
    });
    const review = this.review(candidates);
    const { findings, changes } = review;
    if (refused(review)) {
      return { status: 'refused', findings, changes };
    }
    const plan = Object.freeze({}) as ReloadPlan;
    this.plans.set(plan, {
      candidates,
      identities: review.identities,
      warnings: warningCounts(findings),
    });
    return { status: 'ready', plan, findings, changes };
  }

  prepare(plan: ReloadPlan, id: string): ReloadPreparation {
    const frozen = this.plans.get(plan);
    if (!frozen || typeof id !== 'string' || !id || this.attempts.has(id)) {
      throw new HostError('invalid value');
    }
    const review = this.review(frozen.candidates, frozen.identities);
    const { findings, changes, replacements } = review;
    if (
      refused(review) ||
      [...warningCounts(findings)].some(
        ([key, n]) => n > (frozen.warnings.get(key) ?? 0),
      )
    ) {
      this.plans.delete(plan);
      return { status: 'stale', findings, changes };
    }
    const { scripts, line } = publication(replacements);
    const outcome = immutable<PublishedReload>({
      status: 'published',
      changed: changes.map(c => c.script),
      reports: changes.map(c => ({
        kind: 'stop',
        script: c.script,
        reason: 'reload',
        droppedMessages: [],
        discardedRuns: [],
        pendingCalls: [],
      })),
    });
    const carried = replacements.map(({ s, loaded }, i) => ({
      script: s.name,
      variables: changes[i]!.carried.map((name): [string, Value] => [
        name,
        loaded.variables[loaded.variableNames.indexOf(name)]!,
      ]),
    }));
    const handle = this.handle(id, findings, changes, carried);
    const reservation = {
      plan,
      id,
      outcome,
      install: this.stage(scripts, line),
    };
    this.pause();
    this.attempts.set(id, handle);
    this.active = reservation;
    return handle;
  }

  private handle(
    id: string,
    findings: PreparedReload['findings'],
    changes: PreparedReload['changes'],
    carried: PreparedReload['carried'],
  ): PreparedReload {
    return immutable<PreparedReload>({
      status: 'prepared',
      attemptId: id,
      findings,
      changes,
      carried,
      publish: () => this.resolve(id, 'published'),
      abort: () => this.resolve(id, 'aborted'),
    });
  }

  query(id: string): ReloadAttempt {
    const result = this.attempts.get(id);
    if (!result) {
      throw new HostError('invalid value', 'Unknown Reload Attempt');
    }
    return result;
  }
  release(id: string) {
    if (this.query(id).status === 'prepared') {
      throw new HostError('reload busy');
    }
    this.attempts.set(id, null);
  }

  private resolve(id: string, decision: 'published'): PublishedReload;
  private resolve(id: string, decision: 'aborted'): AbortedReload;
  private resolve(id: string, decision: 'published' | 'aborted') {
    this.worker();
    const previous = this.query(id);
    if (previous.status === decision) {
      return previous;
    }
    const active = this.active;
    if (!active || active.id !== id) {
      throw new HostError('invalid value', 'Conflicting Reload decision');
    }
    if (decision === 'published') {
      active.install();
      this.plans.delete(active.plan);
    }
    const result = decision === 'published' ? active.outcome : aborted;
    this.attempts.set(id, result);
    this.active = undefined;
    this.resume();
    return result;
  }
}
