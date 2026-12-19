// Plans and prepared handles are scoped to this Group's reactor instance.
import { HostError } from '../errors';
import { immutable } from '../reload-types';
import type { Value } from '../values';
import type {
  ReloadPlan,
  ReloadReview,
  ReloadCandidate,
  ReloadPreflight,
  ReloadPreparation,
  ReloadAttempt,
  PreparedReload,
  PublishedReload,
} from '../reload-types';
import type { EnvelopeReloadResult } from '../generated/envelope';
import { decode, type Codec } from './codec';
import {
  encodeJsonMessage,
  decodeJsonView,
  type JsonMessage,
} from './envelope-json';
import type { WasmExchange } from './exchange';
import { InstanceLostError } from './reactor';
import { plain } from './wire';

const invalid = (): never => {
  throw new InstanceLostError('Unexpected Batch Reload reply');
};
const review = (result: EnvelopeReloadResult) =>
  plain(result.evidence) as ReloadReview;

export class WasmBatchReload {
  private readonly plans = new WeakMap<ReloadPlan, string>();
  private active?: {
    attempt: string;
    plan: ReloadPlan;
    prepared: PreparedReload;
  };
  // Never enter the reactor from a GC callback or on the decision path.
  private readonly discarded = new Set<string>();
  private readonly registry = new FinalizationRegistry<string>(
    this.discarded.add.bind(this.discarded),
  );

  constructor(
    private readonly exchange: WasmExchange,
    private readonly codec: Codec,
  ) {}

  private request<
    M extends
      | 'preflight-reload'
      | 'prepare-reload'
      | 'reload-attempt'
      | 'publish-reload'
      | 'abort-reload'
      | 'release-reload-attempt'
      | 'release-reload-plan',
  >(m: M, fields: JsonMessage<M>) {
    return decodeJsonView(
      'reload-result',
      this.exchange.batch(m, encodeJsonMessage(m, fields)),
    );
  }

  private discard(plan: ReloadPlan) {
    this.discarded.add(this.plans.get(plan)!);
    this.plans.delete(plan);
    this.registry.unregister(plan);
  }

  preflight(input: readonly ReloadCandidate[]): ReloadPreflight {
    this.exchange.checkBatch();
    for (const plan of this.discarded) {
      if (this.request('release-reload-plan', { plan }).status !== 'released') {
        invalid();
      }
      this.discarded.delete(plan);
    }
    if (!Array.isArray(input)) {
      throw new HostError('invalid value');
    }
    const candidates = input.map(candidate => {
      if (
        typeof candidate?.name !== 'string' ||
        typeof candidate.source !== 'string'
      ) {
        throw new HostError('invalid value');
      }
      return { name: candidate.name, source: candidate.source };
    });
    const result = this.request('preflight-reload', { candidates });
    if (result.status === 'refused') {
      return { ...review(result), status: 'refused' };
    }
    if (result.status !== 'ready') {
      return invalid();
    }
    const plan = Object.freeze({}) as ReloadPlan;
    this.plans.set(plan, result.plan!);
    this.registry.register(plan, result.plan!, plan);
    return { ...review(result), status: 'ready', plan };
  }

  prepare(plan: ReloadPlan, attempt: string): ReloadPreparation {
    this.exchange.checkBatch();
    const token = this.plans.get(plan);
    if (!token || typeof attempt !== 'string' || !attempt) {
      throw new HostError('invalid value');
    }
    const result = this.request('prepare-reload', { plan: token, attempt });
    if (result.status === 'stale') {
      this.discard(plan);
      return { ...review(result), status: 'stale' };
    }
    if (result.status !== 'prepared') {
      return invalid();
    }
    const prepared = this.prepared(attempt, result);
    this.active = { attempt, plan, prepared };
    this.exchange.pause();
    return prepared;
  }

  private prepared(
    attemptId: string,
    result: EnvelopeReloadResult,
  ): PreparedReload {
    const evidence = review(result);
    const bindings = result.carried!;
    let index = 0;
    const carried = evidence.changes.map(({ script, carried }) => ({
      script,
      variables: carried.map((name): [string, Value] => {
        const row = bindings[index++];
        if (row?.script !== script || row.variable !== name) {
          return invalid();
        }
        return [name, decode(this.codec, row.value)];
      }),
    }));
    if (index !== bindings.length) {
      return invalid();
    }
    const handle = result.handle!;
    return immutable<PreparedReload>({
      ...evidence,
      status: 'prepared',
      attemptId,
      carried,
      publish: () =>
        this.published(attemptId, this.request('publish-reload', { handle })),
      abort: () =>
        this.aborted(attemptId, this.request('abort-reload', { handle })),
    });
  }

  private published(
    attempt: string,
    result: EnvelopeReloadResult,
  ): PublishedReload {
    if (result.status !== 'published') {
      return invalid();
    }
    if (this.active?.attempt === attempt) {
      this.discard(this.active.plan);
      this.active = undefined;
      this.exchange.resume();
    }
    return {
      status: 'published',
      changed: [...result.changed!],
      reports: plain(result.reports) as PublishedReload['reports'],
    };
  }

  private aborted(attempt: string, result: EnvelopeReloadResult) {
    if (result.status !== 'aborted') {
      return invalid();
    }
    if (this.active?.attempt === attempt) {
      this.active = undefined;
      this.exchange.resume();
    }
    return { status: 'aborted' } as const;
  }

  query(attempt: string): ReloadAttempt {
    const result = this.request('reload-attempt', { attempt });
    switch (result.status) {
      case 'prepared':
        return this.active?.attempt === attempt
          ? this.active.prepared
          : invalid();
      case 'published':
        return this.published(attempt, result);
      case 'aborted':
        return this.aborted(attempt, result);
      default:
        return invalid();
    }
  }

  release(attempt: string) {
    if (
      this.request('release-reload-attempt', { attempt }).status !== 'released'
    ) {
      invalid();
    }
  }
}
