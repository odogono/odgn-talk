import type { LoadDiagnostic } from './errors';
import type { LiveRun, Report } from './group';
import { Value } from './values';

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
  policy?: 'queued' | 'dropping' | 'replacing';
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
      kind: 'duplicate' | 'unknown' | 'stopped' | 'state too large';
      severity: 'refusal';
    }
  | { diagnostic: LoadDiagnostic; kind: 'load'; severity: 'refusal' }
  | { kind: 'live run'; run: LiveRun; severity: 'refusal' }
  | {
      candidate: string;
      current: string;
      kind: 'identity';
      previous: string;
      severity: 'refusal';
    }
  | { kind: 'invocation'; location: string; severity: 'refusal' }
  | {
      declaration: 'constant' | 'function' | 'handler';
      kind: 'removed declaration';
      name: string;
      severity: 'warning';
    }
  | { kind: 'removed variable'; name: string; severity: 'warning' }
  | {
      identity: string;
      kind: 'removed extension';
      position: number;
      severity: 'warning';
    }
  | { kind: 'function'; location: string; severity: 'warning' }
  | {
      after: ReloadHandlers;
      arity: number;
      before: ReloadHandlers;
      destination: string;
      id?: string;
      kind: 'message';
      name: string;
      queue: 'mailbox' | 'input';
      severity: 'warning';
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
  ({ plan: ReloadPlan; status: 'ready' } | { status: 'refused' });
export type PublishedReload = {
  changed: string[];
  reports: Report[];
  status: 'published';
};
export type AbortedReload = { status: 'aborted' };
export type PreparedReload = ReloadReview & {
  abort(): AbortedReload;
  attemptId: string;
  carried: { script: string; variables: [string, Value][] }[];
  publish(): PublishedReload;
  status: 'prepared';
};
export type ReloadPreparation =
  PreparedReload | (ReloadReview & { status: 'stale' });
export type ReloadAttempt = PreparedReload | PublishedReload | AbortedReload;

// The records are freshly constructed, with no Host-owned objects. Values
// themselves already have value semantics, including opaque Function Values.
export const immutable = <T>(item: T): T => {
  if (item && typeof item === 'object' && !Value.isValue(item)) {
    for (const child of Object.values(item)) {
      immutable(child);
    }
    Object.freeze(item);
  }
  return item;
};
