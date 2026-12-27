// Snapshot restore and state rehydration for `TsGroup` (ADR 0144, chapter 10).
// Decodes the shared save format sections and rebuilds Scripts, Runs, Waits,
// and queued Host Inputs behind `GroupRestoreHost`.
import { type Grant } from './capabilities';
import { compareCallIds, senderRun } from './call-id';
import { functionHead, type Body } from './code-unit';
import { rateOf } from './costs';
import { HostError, LoadError, ScriptError as HostScriptError } from './errors';
import { costModel, languageVersion } from './generated/machine';
import type {
  Ballot,
  Decision,
  Delivery,
  GroupOptions,
  InputAction,
  JoinWait,
  LimitOverride,
  LoadOptions,
  Message,
  PendingCall,
  QueuedInput,
  Report,
  RestoreResult,
  RunAncestry,
  Running,
  RunOutcome,
  ScriptState,
  SessionPort,
  Settlement,
  TimerAction,
  TsRestoreOptions,
  Waiter,
} from './group';
import { identityOf, type Library } from './library';
import {
  msOf,
  Run,
  type CallContext,
  type Code,
  type Frame,
  type Limits,
  type Member,
  type Resumption,
  type RunHost,
} from './machine';
import { canonicalJSON, grantData, operationsOf } from './manifest';
import {
  makeObject,
  objectKind,
  rebindObject,
  type ObjectState,
} from './objects';
import type { RunAccountingTable } from './run-accounting';
import { openSave, type OpenSave } from './save-file';
import { hexOf, invalidSave } from './save-format';
import { callSites, markRest } from './save-marks';
import type {
  DeliveryRecord,
  Input,
  Mark,
  Part,
  ResumeRecord,
  RunRecord,
  Unit,
} from './save-records';
import { limitNames, runFromRecord } from './save-runs';
import { placeOf, ValueReader } from './save-values';
import { MUSICAL_CLOCK } from './standard-capabilities';
import { standardChecks } from './standard-capability-checks';
import { idList, recordLine, traceValue } from './trace';
import { functionValue, listValues, nothing, text, Value } from './values';
import { memberTimerAction, type Waits } from './waits';

/** Scalar fields `restoreGroup` writes onto `TsGroup` via `assign`. */
export type RestoredFields = {
  broadcasts: number;
  chargeCounter: number;
  deliveries: number;
  drainReports: Report[];
  lastClock: bigint | null;
  randomState: bigint;
  restored: boolean;
  savedName: string | undefined;
  saves: number;
  unsettled: Set<string>;
  waitOrder: number;
};

/** Narrow internal host seam `TsGroup` supplies to snapshot restore. */
export type GroupRestoreHost = {
  accountDrop(d: Delivery): void;
  accountEnd(
    r: Running,
    state: 'terminal' | 'discarded',
    reason?: string,
  ): void;
  readonly accounting: RunAccountingTable;
  accumulateRunCosts(s: ScriptState, run: Run): void;
  ancestry(d: Delivery): RunAncestry;
  applyExtension(
    s: ScriptState,
    source: string,
    prepared?: undefined,
    checkState?: boolean,
  ): void;
  assign(fields: Partial<RestoredFields>): void;
  attachSession(port: SessionPort): void;
  broadcastLine(action: Extract<InputAction, { k: 'broadcast' }>): string;
  deliveryLine(
    record: string,
    id: string | null,
    to: string,
    m: Message,
    fn?: Value,
  ): string;
  readonly discardedDecisions: Decision[];
  failMap(error: HostScriptError | null): Value;
  fingerprint(): Uint8Array;
  flushAccounting(reports: Report[]): void;
  forgetWait(s: ScriptState, r: Running): void;
  readonly functionGroup: object;
  hostFor(s: ScriptState, run: Run, delivery: string | null): RunHost;
  readonly issued: Map<string, [number, number, boolean][]>;
  keepOperations(
    grant: Grant<unknown>,
    names: ReadonlySet<string>,
  ): Grant<unknown>;
  readonly libraryMap: Map<string, Library>;
  load(o: LoadOptions): unknown;
  mailboxSize(s: ScriptState): number;
  readonly musicalClock: Grant<unknown> | undefined;
  readonly name: string;
  readonly objects: Map<string, ObjectState>;
  pendingOperations(): PendingCall[];
  persistentState(s: ScriptState, skip?: number): number;
  reportStop(
    s: ScriptState,
    reason: string,
    runs: Running[],
    messages: Delivery[],
    pendingCalls: string[],
    id?: string | null,
  ): void;
  route(from: ObjectState | null): { at: ObjectState; s: ScriptState } | null;
  runsOf(s: ScriptState): Running[];
  readonly scripts: ScriptState[];
  setInputs(inputs: QueuedInput[]): void;
  settleLine(id: string, settlement: Settlement): string;
  readonly waits: Waits<Running, ScriptState>;
};

export const restoreGroup = <G>(
  bytes: Uint8Array,
  o: TsRestoreOptions,
  createGroup: (options: GroupOptions) => { group: G; host: GroupRestoreHost },
): { group: G; result: RestoreResult } => {
  const save = openSave(bytes);
  let emitting = false;
  const { group: groupInstance, host: group } = createGroup({
    name: o.name,
    onReady: o.onReady,
    ...(o.musicalClock ? { musicalClock: o.musicalClock } : {}),
    trace: o.trace
      ? line => {
          if (emitting) {
            o.trace?.(line);
          }
        }
      : undefined,
  });
  const saveId = `s${save.saveIdCounter}`;
  const disposed: [string, string][] = [];
  const unbound: string[] = [];
  const objects: ObjectState[] = [];
  for (const object of save.objects) {
    const kind = objectKind(object.kind);
    if (!kind) {
      throw new HostError(
        'save mismatch',
        `Unknown Object Kind ${object.kind}`,
      );
    }
    const key = `${object.kind}\u0000${object.id}`;
    if (group.objects.has(key) || (object.retired && !object.disposed)) {
      invalidSave();
    }
    const state = makeObject(kind, object.id, undefined);
    state.disposed = object.disposed;
    state.held = object.held;
    state.retired = object.retired;
    group.objects.set(key, state);
    objects.push(state);
  }
  save.objects.forEach((object, i) => {
    objects[i]!.parent =
      object.parent === undefined ? null : objects[object.parent]!;
  });
  for (const library of o.libraries) {
    group.libraryMap.set(library.name, library);
  }
  let mismatch = save.libraries.some(
    l =>
      !group.libraryMap.has(l.name) ||
      identityOf(group.libraryMap.get(l.name)!) !== hexOf(l.identity),
  );
  // A mismatch in anything but Script code is never partial (ADR 0143).
  let wholeGroup =
    save.language !== languageVersion || save.costModel !== costModel.version;
  const changed = new Set<string>();
  let loadFailure: LoadError | undefined;
  const names = new Set<string>();
  for (const [i, script] of save.scripts.entries()) {
    if (names.has(script.name)) {
      invalidSave();
    }
    names.add(script.name);
    const identities = [script.identity, ...script.extensions].map(hexOf);
    const embedded = save.sources?.[i];
    if (
      save.sources &&
      (!embedded || embedded.extensions.length !== script.extensions.length)
    ) {
      invalidSave();
    }
    const supplied = save.sources
      ? undefined
      : o.scriptSources?.({ name: script.name, identities: [...identities] });
    if (!save.sources && !supplied) {
      throw new HostError(
        'save mismatch',
        `Missing sources for Script ${script.name}`,
      );
    }
    const sources = supplied
      ? [supplied.source, ...(supplied.extensions ?? [])]
      : [embedded!.source, ...embedded!.extensions];
    if (sources.some(source => typeof source !== 'string')) {
      throw new HostError('invalid value', 'Script sources must be text');
    }
    const grants: Record<string, Grant<unknown>> = Object.create(null);
    const revoked = new Set<string>();
    const grantNames = new Set<string>();
    let musicalClock: Grant<unknown> | undefined;
    for (const grant of script.grants) {
      if (grantNames.has(grant.name)) {
        invalidSave();
      }
      grantNames.add(grant.name);
      const declared = operationsOf(grant.declarations);
      if (
        declared.capability !== grant.capability ||
        grant.operations.some(op => !declared.operations.has(op.name))
      ) {
        invalidSave();
      }
      // The musical clock re-binds to the restored Group's own.
      const offered =
        grant.name === MUSICAL_CLOCK
          ? group.musicalClock
          : o.grants(script.name, grant.name);
      const rebound = offered
        ? group.keepOperations(
            offered,
            new Set(grant.operations.map(op => op.name)),
          )
        : undefined;
      // A pruned Grant can retain a closer without its opener. These are
      // saved declarations, not a new Host Capability definition.
      const placeholder: Grant<unknown> = {
        binding: undefined,
        ops: new Set(grant.operations.map(op => op.name)),
        capability: {
          name: grant.capability,
          operations: declared.operations,
          grant: () => {
            throw new HostError(
              'invalid value',
              'A saved declaration has no Host implementation',
            );
          },
        },
      };
      if (!rebound) {
        revoked.add(grant.name);
        unbound.push(`${script.name}.${grant.name}`);
      } else if (canonicalJSON(grantData(rebound)) !== grant.declarations) {
        wholeGroup = true;
      }
      if (grant.name === MUSICAL_CLOCK) {
        musicalClock = rebound ?? placeholder;
      } else {
        grants[grant.name] = rebound ?? placeholder;
      }
    }
    if (loadFailure) {
      continue;
    }
    try {
      group.load({
        name: script.name,
        source: sources[0]!,
        forbidSuspension: save.suspension?.includes(i) === true,
        limits: limitsOf(script.limits),
        grants,
        owner:
          script.owner === undefined
            ? undefined
            : objects[script.owner]!.handle,
        objects: Object.fromEntries(
          script.objects.map(x => [
            x.name,
            (x.object === undefined ? invalidSave() : objects[x.object]!)
              .handle,
          ]),
        ),
      });
      const state = group.scripts.at(-1)!;
      if (musicalClock) {
        state.grants = new Map(state.grants).set(MUSICAL_CLOCK, musicalClock);
      }
      for (const source of sources.slice(1)) {
        group.applyExtension(state, source, undefined, false);
      }
      if (
        state.units.length !== identities.length ||
        state.units.some((unit, i) => unit.identity !== identities[i])
      ) {
        changed.add(script.name);
      }
      state.revoked = revoked;
      state.unbound = new Set(revoked);
    } catch (error) {
      if (!(error instanceof LoadError)) {
        throw error;
      }
      loadFailure = error;
    }
  }
  save.objects.forEach((object, i) => {
    objects[i]!.owner = object.ownerOf ?? null;
  });
  const savedFingerprint = hexOf(save.groupFingerprint);
  mismatch ||=
    wholeGroup ||
    changed.size > 0 ||
    hexOf(group.fingerprint()) !== savedFingerprint;
  const partial = mismatch && !wholeGroup && o.onMismatch === 'reload changed';
  const variablesOnly = mismatch && !partial;
  const withheld = save.libraries
    .filter(l => !group.libraryMap.has(l.name))
    .map(l => l.name);
  const restoreLine = (result?: RestoreResult) =>
    recordLine(
      'restore',
      [],
      [
        ['from', saveId],
        [
          'mismatch',
          o.onMismatch === 'variables only'
            ? 'variables-only'
            : o.onMismatch === 'reload changed'
              ? 'reload-changed'
              : null,
        ],
        ['mailbox', o.keepMailbox ? 'keep' : null],
        ['unbound', unbound.length ? idList(unbound) : null],
        ['withheld', withheld.length ? idList(withheld) : null],
        ['fingerprint', savedFingerprint],
        [
          'mode',
          result
            ? result.variablesOnly
              ? 'variables-only'
              : partial
                ? 'partial'
                : 'full'
            : null,
        ],
        ['reloaded', result?.reloaded.length ? idList(result.reloaded) : null],
        [
          'pending',
          result?.pending.length ? idList(result.pending.map(p => p.id)) : null,
        ],
        [
          'disposed',
          disposed.length
            ? traceValue(
                listValues(
                  disposed.map(
                    ([kind, id]) =>
                      group.objects.get(`${kind}\u0000${id}`)!.handle.value,
                  ),
                ),
              )
            : null,
        ],
        [
          'discarded',
          result?.discardedRuns.length ? idList(result.discardedRuns) : null,
        ],
        [
          'dropped',
          result?.droppedMessages.length
            ? idList(result.droppedMessages)
            : null,
        ],
        [
          'abandoned',
          result?.abandonedCalls.length ? idList(result.abandonedCalls) : null,
        ],
      ],
      true,
    );
  if (mismatch && o.onMismatch === 'reject') {
    o.trace?.(restoreLine());
    o.trace?.(recordLine('refused', [], [['code', '"save mismatch"']]));
    throw new HostError('save mismatch');
  }
  if (loadFailure) {
    throw loadFailure;
  }
  for (const [i, object] of save.objects.entries()) {
    const state = objects[i]!;
    // A saved disposed object, retired or not, needs no native object, so
    // the Host isn't asked to resolve it and it isn't listed in `disposed`.
    if (object.disposed) {
      rebindObject(state, undefined);
      continue;
    }
    const resolved = o.resolve(object.kind, object.id);
    rebindObject(state, resolved?.native);
    state.disposed = !resolved;
    if (!resolved) {
      disposed.push([object.kind, object.id]);
    }
  }
  for (const [i, script] of save.scripts.entries()) {
    group.scripts[i]!.objects = Object.fromEntries(
      script.objects.map(x => [x.name, objects[x.object!]!.handle]),
    );
  }
  const state = readState(
    group,
    save,
    objects,
    partial ? changed : variablesOnly,
  );
  const result: RestoreResult = {
    reports: [],
    variablesOnly,
    reloaded: partial
      ? save.scripts.flatMap(s => (changed.has(s.name) ? [s.name] : []))
      : [],
    pending: [],
    disposed,
    discardedRuns: [],
    droppedMessages: [],
    abandonedCalls: [],
  };
  group.assign({
    drainReports: result.reports,
    saves: save.saveIdCounter,
    savedName: save.group.name,
  });
  applyState(group, state, {
    partial,
    changed,
    variablesOnly,
    result,
    keepMailbox: partial && !!o.keepMailbox,
  });
  group.flushAccounting(result.reports);
  // Only a full restore keeps them: the others change the state.
  if (!partial && !variablesOnly) {
    group.accounting.keepChanged(state.accounting.changedRoots);
  }
  emitting = true;
  o.trace?.(restoreLine(result));
  if (o.session) {
    group.attachSession(o.session);
  }
  return { group: groupInstance, result };
};

/**
 * A save's second pass: its values, read against the restored Scripts'
 * code, and every section that holds them.
 */
const readState = (
  host: GroupRestoreHost,
  save: OpenSave,
  objects: readonly ObjectState[],
  changed: boolean | ReadonlySet<string>,
) => {
  const stale = (home: string) =>
    changed === true || (changed !== false && changed.has(home));
  const byName = new Map(host.scripts.map(s => [s.name, s]));
  const codes = save.functions.map((f): unknown => {
    const s = byName.get(f.home);
    if (f.body && s && !stale(f.home)) {
      const code = unitCode(host, s, f.body.unit, save);
      const body = code.unit.bodies[f.body.body] ?? invalidSave();
      const head = functionHead({ body })!;
      if (
        head.min !== f.required ||
        head.max !== f.total ||
        (head.name ?? '') !== f.name ||
        code.identity !== hexOf(f.unit)
      ) {
        invalidSave();
      }
      return { code, body, home: s.loaded };
    }
    if (f.total < f.required) {
      invalidSave();
    }
    // A stale named function still answers its documentation, from its
    // unit if the Script still holds it.
    const unit = s?.loaded.units.find(u => u.identity === hexOf(f.unit));
    const body = f.name
      ? unit?.unit.bodies.find(b => b.kind === 'function' && b.name === f.name)
      : undefined;
    return {
      home: { live: false },
      ...(body?.doc ? { doc: body.doc } : {}),
      head: { min: f.required, max: f.total, name: f.name || null },
      unit: hexOf(f.unit),
    };
  });
  const values = new ValueReader(
    objects,
    save.functions.map(f => f.home),
    (i, display, home, captures) => {
      const { home: displayHome, place } = placeOf(display);
      const c = (
        i === undefined
          ? {
              home: { live: false },
              head: { min: 0, max: 0, name: null },
              unit: '',
            }
          : codes[i]
      ) as {
        body?: Body;
        code?: Code;
        home: { live?: boolean; name?: string };
        unit?: string;
      };
      const live = !!c.body && !!c.code;
      if (live && c.home.name !== home) {
        invalidSave();
      }
      const v = functionValue({
        group: host.functionGroup,
        home,
        displayHome,
        place,
        identity: live
          ? `${home}#${c.code!.identity || c.code!.name}#${c.body!.index}`
          : `${home}#${c.unit}#${place}`,
        maySuspend: live ? c.body!.maySuspend : false,
        captures,
        code: c,
      });
      return v.toString() === display ? v : invalidSave();
    },
  );
  const { discards, changedRoots, ...records } = save.values(values);
  return {
    ...records,
    accounting: { discards, changedRoots },
    group: save.group,
    save,
  };
};

/** A unit's code, relative to a Script, as a save names it. */
const unitCode = (
  host: GroupRestoreHost,
  s: ScriptState,
  unit: Unit,
  save: OpenSave,
): Code => {
  switch (unit.k) {
    case 'own':
      return s.loaded.units[0]!;
    case 'extension':
      return s.loaded.units[unit.extension + 1] ?? invalidSave();
    case 'library':
    case 'stdlib': {
      const name =
        unit.k === 'stdlib'
          ? unit.name
          : (save.libraries[unit.library] ?? invalidSave()).name;
      const seen = new Set<Code>();
      const work = [...s.loaded.units];
      while (work.length) {
        const code = work.pop()!;
        for (const [n, imported] of code.libraries) {
          if (n === name && imported.stdlib === (unit.k === 'stdlib')) {
            return imported;
          }
          if (!seen.has(imported)) {
            seen.add(imported);
            work.push(imported);
          }
        }
      }
      return invalidSave();
    }
  }
};

const expiredJoin = (rec: RunRecord<Value>) =>
  rec.suspendedAt === 'join-end' &&
  rec.resumeWith.k === 'timeout' &&
  rec.waited.block;

// Older Zig saves kept pending member Waits until the Run resumed (ADR 0216).
// Use the validated members in start order, even if an old Wait is absent
// from the timer order. A missing result alone proves nothing in a TS save.
const repairJoinWaits = (rec: RunRecord<Value>, running: Running) => {
  if (!expiredJoin(rec) || !rec.join?.members.some(m => m.pending)) {
    return;
  }
  const { resumption } = running.run.savedState();
  if (resumption?.k !== 'deadline') {
    return invalidSave();
  }
  resumption.abandon = rec.join.members.flatMap(m =>
    m.cut || m.pending ? [m.waited.id] : [],
  );
};

/** Publishes a save's state in the restored Group. */
const applyState = (
  host: GroupRestoreHost,
  state: ReturnType<typeof readState>,
  o: {
    changed: ReadonlySet<string>;
    keepMailbox: boolean;
    partial: boolean;
    result: RestoreResult;
    variablesOnly: boolean;
  },
) => {
  const { result, variablesOnly, partial, changed, keepMailbox } = o;
  const objects = [...host.objects.values()];
  const g = state.group;
  const lastClock = g.clock.seconds * 1_000_000n + BigInt(g.clock.micros);
  host.assign({
    deliveries: g.deliveries,
    broadcasts: g.broadcasts,
    lastClock,
    randomState: g.randomState,
    waitOrder: g.timers,
    chargeCounter: g.chargeCounter,
  });
  for (const x of g.issued) {
    if (!x.ranges.length) {
      invalidSave();
    }
    host.issued.set(
      x.run,
      x.ranges.map(r => [r.first, r.last, r.eligible]),
    );
  }
  host.accounting.importSave({
    runOrder: g.runOrder,
    discards: state.accounting.discards,
  });
  const object = (i: number | undefined) =>
    i === undefined ? null : (objects[i] ?? invalidSave());
  // Every Decision a save holds, by its id, so its ballots are shared.
  const decisions = new Map<string, Decision>();
  const decisionOf = (id: string, broadcast: boolean) => {
    let d = decisions.get(id);
    if (!d) {
      d = { id, broadcast, ballots: [], resolve: () => {} };
      decisions.set(id, d);
    }
    return d;
  };
  const markOf = (m: Mark<Value>) => m;
  const resultOf = (part: Part<Value>): Ballot['result'] =>
    part.k === 'allowed'
      ? { verdict: 'allowed' }
      : part.k === 'vetoed'
        ? {
            verdict: 'vetoed',
            veto: {
              script: markOf(part.mark).script,
              run: part.mark.run,
              reason: part.mark.reason ?? nothing,
            },
          }
        : part.k === 'undecided'
          ? {
              verdict: 'undecided',
              undecided: {
                script: part.mark.script,
                ...(part.mark.run ? { run: part.mark.run } : {}),
                outcome: part.mark.outcome as RunOutcome,
              },
            }
          : undefined;
  const openParts = new Map<number, Part<Value>>();
  for (const b of state.decisions.open) {
    const d = decisionOf(`b${b.id}`, true);
    for (const p of b.parts) {
      const ballot: Ballot = { decision: d, delivery: `d${p.delivery}` };
      const r = resultOf(p.part);
      if (r) {
        ballot.result = r;
      }
      d.ballots.push(ballot);
      openParts.set(p.delivery, p.part);
    }
  }
  const deliveryOf = (
    rec: DeliveryRecord<Value>,
    s: ScriptState | null,
    verdict = false,
  ): Delivery => {
    const id = rec.id ? `d${rec.id}` : null;
    const reply = rec.waits ? (rec.from ?? invalidSave()) : null;
    const target = object(rec.target);
    const at = object(rec.at);
    const passedBy = object(rec.passedBy);
    const owner = s?.owner ?? null;
    const d: Delivery = {
      id,
      from: rec.from ?? null,
      message: rec.message,
      args: rec.args,
      limits: Object.fromEntries(
        Object.entries(rec.limits ?? {}).filter(([, v]) => v !== undefined),
      ) as LimitOverride,
      reply,
      // The Host's future belongs to the old Group; a restored Delivery
      // keeps only that its sender waits.
      request: rec.request ? detachedRequest : null,
      ...(rec.during ? { during: rec.during } : {}),
      ...(rec.function ? { fn: rec.function } : {}),
      ...(rec.broadcast ? { broadcast: `b${rec.broadcast}` } : {}),
      // A message on an object's path reads it from the object it is
      // at, or after a climb from the parent of the one that passed it.
      ...(passedBy
        ? { path: { after: true, from: passedBy } }
        : at
          ? { path: { after: false, from: at } }
          : {}),
      target: passedBy || at ? target : rec.broadcast ? null : owner,
      at: passedBy ? at : at ? (host.route(at)?.at ?? null) : owner,
    };
    if (rec.function && rec.function.kind !== 'function') {
      invalidSave();
    }
    d.ancestry = {
      rootDelivery: rec.root ? `d${rec.root}` : (id ?? invalidSave()),
      ...(rec.from
        ? {
            parentRun: senderRun(rec.from),
            ...(reply ? { parentCall: reply } : {}),
          }
        : {}),
    };
    if (rec.decides) {
      const d0 = rec.broadcast
        ? decisionOf(`b${rec.broadcast}`, true)
        : decisionOf(id ?? invalidSave(), false);
      let ballot = d0.ballots.find(b => b.delivery === id);
      if (!ballot) {
        ballot = { decision: d0, delivery: id! };
        d0.ballots.push(ballot);
        if (!rec.decision && !verdict) {
          ballot.result = { verdict: 'allowed' };
        }
      }
      d.ballot = ballot;
    }
    host.ancestry(d);
    return d;
  };

  // Calls, as their Runs' contexts: the Operation comes from their waits.
  const operations = new Map<number, string>();
  for (const r of state.runs) {
    for (const w of [
      r.waiting,
      r.waited,
      ...(r.join?.members.flatMap(m => [m.pending, m.waited]) ?? []),
    ]) {
      if (w?.call !== undefined) {
        operations.set(w.call, w.operation);
      }
    }
  }
  const contexts = new Map<number, CallContext>();
  const runIndex = new Map<string, number>();
  state.runs.forEach((r, i) => runIndex.set(r.id, i));
  const callOf = (i: number, s: ScriptState): CallContext => {
    let ctx = contexts.get(i);
    if (ctx) {
      return ctx;
    }
    const c = state.calls[i] ?? invalidSave();
    const operation = operations.get(i) ?? invalidSave();
    if (c.script !== s.name) {
      invalidSave();
    }
    const grant = s.grants.get(c.grant) ?? invalidSave();
    const op = grant.capability.operations.get(operation) ?? invalidSave();
    ctx = {
      id: c.id,
      op,
      // Every call converts at the `capability` rate, a Remote Send's
      // included, whose instruction is a `send` (chapter 5).
      rate: rateOf('capability'),
      named: [
        ['capability', text(c.grant)],
        ['operation', text(operation)],
      ],
      declared: op.cost.fuel,
      opName: `${c.grant}.${operation}`,
      adoptable: c.start,
      ...(op.mode === 'suspending' && standardChecks(op)?.result
        ? { args: [...c.args] }
        : {}),
    };
    callSites.set(ctx, {
      args: c.args,
      charged: c.charged,
      at: { unit: c.atUnit, pc: c.atPc, line: c.atLine, col: c.atColumn },
      now: c.now.seconds * 1_000_000n + BigInt(c.now.micros),
      // Before any call this Group makes, in the order they were made.
      order: Number.MIN_SAFE_INTEGER + i,
      segment: c.segment,
    });
    contexts.set(i, ctx);
    return ctx;
  };

  // Each Script's counters, variables and Runs.
  let at = 0;
  const restored: {
    pendingId?: string;
    rec: (typeof state.runs)[number];
    running: Running;
    s: ScriptState;
  }[] = [];
  const carried = new Map<ScriptState, Value[]>();
  for (const [i, sr] of state.scripts.entries()) {
    const script = host.scripts[i]!;
    if (sr.name !== script.name) {
      invalidSave();
    }
    script.runs = sr.runs;
    script.fuelTotal = sr.fuelTotal;
    script.allocTotal = sr.allocTotal;
    script.faults = sr.faults;
    script.disabled = new Set(
      sr.grants.filter(x => x.disabled).map(x => x.name),
    );
    for (const x of sr.grants) {
      if (x.revoked) {
        script.revoked.add(x.name);
      }
    }
    if (sr.variableNames.length !== sr.variables.length) {
      invalidSave();
    }
    const reloading = partial && changed.has(script.name);
    const skim = variablesOnly || reloading;
    const records = state.runs.slice(at, at + state.perScript[i]!);
    at += state.perScript[i]!;
    for (const rec of records) {
      if (!rec.id.startsWith(`${script.name}/r`)) {
        invalidSave();
      }
      const verdictHeld = rec.verdict;
      const running = skim
        ? skimRun(
            rec,
            script,
            deliveryOf(rec.delivery, script, verdictHeld),
            c => (state.calls[c] ?? invalidSave()).id,
          )
        : (() => {
            const out = runFromRecord(rec, {
              script,
              now: lastClock,
              invalid: invalidSave,
              code: unit => unitCode(host, script, unit, state.save),
              call: c => callOf(c, script),
              delivery: d => deliveryOf(d, script, verdictHeld),
              make: () => {
                const run = new Run(
                  script.loaded,
                  script.loaded.unit.bodies[0]!,
                  [],
                  limitsOf(rec.limits),
                );
                return run;
              },
            });
            return out;
          })();
      const r = 'running' in running ? running.running : running;
      if (skim) {
        skimmed.add(r);
      }
      restored.push({
        running: r,
        rec,
        s: script,
        ...('pendingId' in running && running.pendingId
          ? { pendingId: running.pendingId }
          : {}),
      });
      host.accounting.restoreRun(
        r.delivery,
        script.name,
        rec.id,
        rec.order,
        rec.fuel,
      );
      markRest(r, { fuel: rec.segmentFuel, alloc: rec.segmentAlloc });
    }
    let variables = sr.variables;
    if (skim) {
      for (const x of restored.filter(x => x.s === script)) {
        if (x.rec.continuing && x.rec.segmentBase) {
          variables = x.rec.segmentBase;
        }
      }
    }
    const kept = script.loaded.variableNames.map((name, j) => {
      const old = sr.variableNames.indexOf(name);
      return old >= 0 ? variables[old]! : script.loaded.variables[j]!;
    });
    if (reloading) {
      carried.set(script, kept);
    } else if (!variablesOnly) {
      // Only a full restore's Runs see the extensions' first values, as
      // their segment bases do.
      script.loaded.variables = kept;
    } else {
      script.loaded.variables = kept;
    }
    if (!skim) {
      script.loaded.live = sr.stopped === undefined;
      const definitions = script.loaded.units.flatMap(u => u.definitions);
      if (sr.definitions.length !== definitions.length) {
        invalidSave();
      }
      let d = 0;
      for (const unit of script.loaded.units) {
        for (let k = 0; k < unit.definitions.length; k++) {
          unit.definitions[k] = sr.definitions[d++]!;
        }
      }
    }
  }
  // Each Script's work, suspended and parked Runs.
  const runningAt = (i: number) => restored[i]?.running ?? invalidSave();
  for (const [i, script] of host.scripts.entries()) {
    const mine = restored.filter(x => x.s === script);
    const queue = state.work[i]!.map(item =>
      item.k === 'run'
        ? restored[item.run]?.s === script
          ? runningAt(item.run)
          : invalidSave()
        : deliveryOf(item.delivery, script),
    );
    const queued = new Set(queue.filter((q): q is Running => 'run' in q));
    const suspended = new Set<Running>();
    const parked: Running[] = [];
    for (const x of mine) {
      if (x.rec.parked) {
        parked.push(x.running);
      } else if (!queued.has(x.running)) {
        suspended.add(x.running);
      }
      if (x.rec.parked && queued.has(x.running)) {
        invalidSave();
      }
    }
    const sr = state.scripts[i]!;
    Object.assign(script, {
      debt: sr.debt,
      incoming: 0,
      parked,
      queue,
      stopped: sr.stopped !== undefined,
      ...(sr.stopped !== undefined ? { stopReason: sr.stopped } : {}),
      suspended,
    });
  }
  // Discarded Decisions a variables-only restore left for the first Pump.
  for (const x of state.decisions.deferred) {
    const d = decisionOf(
      x.broadcast ? `b${x.broadcast}` : `d${x.id}`,
      !!x.broadcast,
    );
    d.discarded = true;
    const ballot: Ballot = {
      decision: d,
      delivery: `d${x.id}`,
      ...(x.mark
        ? {
            result: resultOf({
              k: x.mark.outcome === 'vetoed' ? 'vetoed' : 'undecided',
              mark: x.mark,
            } as Part<Value>)!,
          }
        : {}),
    };
    d.ballots.push(ballot);
    if (!host.discardedDecisions.includes(d)) {
      host.discardedDecisions.push(d);
    }
  }
  // The Host inputs queued for the next Pump.
  const inputs = state.inputs.map(x =>
    inputOf(host, x, deliveryOf, object, decisionOf),
  );
  for (const input of inputs) {
    if (input.action.k === 'delivery' && input.action.state) {
      input.action.state.incoming++;
    }
  }

  if (variablesOnly) {
    for (const [i, script] of host.scripts.entries()) {
      const mine = restored.filter(x => x.s === script);
      result.discardedRuns.push(...mine.map(x => x.running.id));
      result.droppedMessages.push(
        ...script.queue
          .filter((q): q is Delivery => !('run' in q))
          .flatMap(d => (d.id ? [d.id] : [])),
      );
      for (const x of mine) {
        host.accountEnd(x.running, 'discarded', 'variables-only restore');
        host.accumulateRunCosts(script, x.running.run);
        discardDecision(host, x.running.delivery, script.name, x.running.id);
      }
      for (const item of script.queue) {
        if (!('run' in item)) {
          host.accountDrop(item);
          discardDecision(host, item, script.name);
        }
      }
      Object.assign(script, {
        queue: [],
        suspended: new Set(),
        parked: [],
        debt: 0,
      });
      script.stopped = false;
      delete script.stopReason;
      void i;
      if (script.loaded.variablesSize() > script.limits.persistentState) {
        throw new HostError('state too large');
      }
    }
    const pending = new Set<string>();
    for (const x of restored) {
      for (const id of awaitedCallIds(x.rec, state.calls)) {
        pending.add(id);
      }
    }
    result.abandonedCalls = [...pending].sort(compareCallIds);
    for (const input of inputs) {
      if (input.action.k === 'delivery') {
        const delivery = input.action.delivery;
        if (delivery.id) {
          result.droppedMessages.push(delivery.id);
        }
        const action = input.action;
        const name =
          action.state?.name ??
          (typeof action.to === 'string' ? action.to : action.to.owner) ??
          '';
        host.accountDrop(delivery);
        discardDecision(host, delivery, name);
      } else if (input.action.k === 'broadcast' && input.action.decision) {
        input.action.decision.discarded = true;
        host.discardedDecisions.push(input.action.decision);
      }
    }
    for (const s of host.scripts) {
      s.incoming = 0;
    }
  } else {
    importWaits(host, state, restored);
    for (const { action } of inputs) {
      if (action.k === 'target' && action.blocked) {
        action.state.blocks = (action.state.blocks ?? 0) + 1;
      }
    }
    host.accounting.restoreBroadcasts(state.save.broadcastAncestry);
    for (const input of inputs.slice(0, state.save.recordedInputs)) {
      input.traced = true;
    }
    host.setInputs(inputs);
    for (const x of restored) {
      if (partial && changed.has(x.s.name)) {
        continue;
      }
      x.running.run.validateSnapshot(knownCode(host));
      repairJoinWaits(x.rec, x.running);
      x.running.run.host = host.hostFor(
        x.s,
        x.running.run,
        x.running.delivery.id,
      );
      x.running.run.persistentState = () => host.persistentState(x.s, 1);
    }
    const abandoned: string[] = [];
    for (const [script, variables] of carried) {
      const ended = reloadRestored(host, script, keepMailbox);
      result.discardedRuns.push(...ended.runs);
      result.droppedMessages.push(...ended.messages);
      abandoned.push(...ended.pendingCalls);
      script.loaded.variables = variables;
      // A kept mailbox counts toward the cap, as a live Reload's does.
      if (
        script.loaded.variablesSize() + host.mailboxSize(script) >
        script.limits.persistentState
      ) {
        throw new HostError('state too large');
      }
    }
    result.abandonedCalls = abandoned.sort(compareCallIds);
    result.pending = host.pendingOperations();
    const settled = new Set(
      inputs.flatMap(input =>
        input.action.k === 'settle' ? [input.action.id] : [],
      ),
    );
    host.assign({
      unsettled: new Set(
        result.pending.map(p => p.id).filter(id => !settled.has(id)),
      ),
    });
  }
  host.assign({ restored: true });
  // A restore reports every live Run and root afresh.
  host.accounting.resetReported();
};

/** Restores the wait table: each wait's timers, in the order waits began. */
const importWaits = (
  host: GroupRestoreHost,
  state: ReturnType<typeof readState>,
  restored: {
    pendingId?: string;
    rec: RunRecord<Value>;
    running: Running;
    s: ScriptState;
  }[],
) => {
  const joins = new Map<Running, JoinWait>();
  const joinOf = (x: (typeof restored)[number]) => {
    let join = joins.get(x.running);
    if (!join) {
      const r = x.running.run.savedState();
      const sus = r.suspended;
      if (sus?.k !== 'join') {
        return invalidSave();
      }
      join = { members: sus.members, mode: sus.mode, answers: new Map() };
      x.rec.join?.members.forEach((m, i) => {
        const member = sus.members[i]!;
        if (!m.pending) {
          if (sus.mode === 'first') {
            join!.failedCount = (join!.failedCount ?? 0) + 1;
            if (
              member.failure &&
              (!join!.firstFailure || i < join!.firstFailure.index)
            ) {
              join!.firstFailure = { index: i, failure: member.failure };
            }
          } else if (member.answer !== undefined) {
            join!.answers.set(member.id, {
              k: m.with.k === 'reply' ? 'reply' : 'answer',
              value: member.answer,
              fuel: m.with.k === 'answer' ? m.with.fuel : 0,
            } as Resumption);
          } else if (member.failure) {
            join!.answers.set(member.id, member.failure);
          }
        }
      });
      if (sus.deadline && x.rec.waiting) {
        join.deadline = host.waits.timer(
          x.rec.waiting.deadline ?? invalidSave(),
          {
            k: 'deadline',
            s: x.s,
            running: x.running,
            after: sus.deadline.after,
            join,
          },
          x.running,
        );
      }
      joins.set(x.running, join);
    }
    return join;
  };
  const seen = new Set<string>();
  for (const w of state.waits) {
    const x = restored[w.run] ?? invalidSave();
    const key = `${w.run}:${w.member}`;
    if (seen.has(key)) {
      invalidSave();
    }
    seen.add(key);
    // A Partial Restore discards a changed Script's Runs, waits and all.
    if (skimmed.has(x.running)) {
      continue;
    }
    const r = x.running.run.savedState();
    const { s, running, rec } = x;
    if (w.member !== undefined) {
      const m = rec.join?.members[w.member];
      if (!m?.pending) {
        invalidSave();
      }
      // Validate the saved order above, but never arm a timer for a Join
      // that already ended. Restore repairs its deferred records separately.
      if (expiredJoin(rec)) {
        continue;
      }
      if (r.suspended?.k !== 'join') {
        // A preempted Join's started members already have live timers, each in
        // the place its wait has here.
        const open = r.join?.members[w.member];
        if (open) {
          open.order = host.waits.reserve();
          host.waits.timer(
            open.at,
            memberTimerAction(open),
            running,
            open.order,
          );
        }
        continue;
      }
      const join = joinOf(x);
      const member = join.members[w.member]!;
      const timer = host.waits.timer(
        member.at,
        memberTimerAction(member),
        running,
      );
      host.waits.add(member.id, s, running, timer, join);
      continue;
    }
    const p = rec.waiting ?? invalidSave();
    const sus = r.suspended ?? invalidSave();
    // eslint-disable-next-line unicorn/consistent-function-scoping -- Each wait closes over its own Run and Script.
    const deadline = (extra: Partial<TimerAction> = {}) =>
      ({
        k: 'deadline',
        s,
        running,
        after: sus.deadline?.after ?? msOf(p.after),
        ...extra,
      }) as TimerAction;
    if (sus.k === 'wait') {
      host.waits.timer(
        p.deadline ?? invalidSave(),
        p.block ? deadline() : { k: 'wake', s, running },
        running,
      );
    } else if (sus.k === 'wait-for') {
      const waiter: Waiter = { running, timers: [] };
      if (p.block) {
        waiter.timers.push(
          host.waits.timer(
            p.deadline ?? invalidSave(),
            deadline({ waiter }),
            running,
          ),
        );
      } else {
        const fire = (branch: number): TimerAction => ({
          k: 'event',
          s,
          waiter,
          branch,
        });
        if (
          sus.timeout !== null &&
          p.branch === 0 &&
          p.deadline !== undefined
        ) {
          waiter.timers.push(host.waits.timer(p.deadline, fire(0), running));
        }
        const branches = p.event?.branches ?? [];
        branches.forEach((b, n) => {
          if (b.k === 'after') {
            waiter.timers.push(host.waits.timer(b.at, fire(n + 1), running));
          }
        });
      }
      host.waits.addWaiter(s, waiter);
    } else if (sus.k === 'join') {
      joinOf(x);
    } else {
      const id = x.pendingId ?? invalidSave();
      const ms = sus.k === 'ask' ? sus.ms : running.run.limits.maxWaitMs;
      // Only the musical clock's call, outside a Timeout Block, has no
      // deadline (chapter 9, The musical clock).
      if (ms === null && !p.block) {
        if (p.deadline !== undefined) {
          invalidSave();
        }
        host.waits.add(id, s, running);
        continue;
      }
      const timer = host.waits.timer(
        p.deadline ?? invalidSave(),
        {
          k: 'call',
          id,
          ms: ms ?? 0,
          ...(sus.k === 'ask' ? { abort: sus.abort } : {}),
          ...(p.block
            ? { deadline: sus.deadline?.after ?? msOf(p.after) }
            : {}),
        },
        running,
      );
      host.waits.add(id, s, running, timer);
    }
  }
  // A suspended Join always waits on its members, so each must have a wait.
  for (const x of restored) {
    if (
      !skimmed.has(x.running) &&
      x.running.run.savedState().suspended?.k === 'join'
    ) {
      joinOf(x);
    }
  }
  host.waits.importTimerSeq(host.waits.exportState().timerSeq);
};

/** A queued Host input from its record, with the Trace line it was given. */
const inputOf = (
  host: GroupRestoreHost,
  x: Input<Value>,
  deliveryOf: (d: DeliveryRecord<Value>, s: ScriptState | null) => Delivery,
  object: (i: number | undefined) => ObjectState | null,
  decisionOf: (id: string, broadcast: boolean) => Decision,
): QueuedInput => {
  const scriptOfRun = (id: string) =>
    host.scripts.find(s => id.startsWith(`${s.name}/r`))?.name ?? invalidSave();
  const failOf = (w: ResumeRecord<Value>): HostScriptError | null =>
    w.k === 'failed'
      ? new HostScriptError(
          w.failure.code,
          w.failure.message ?? '',
          w.failure.data ?? nothing,
        )
      : w.k === 'broken'
        ? null
        : invalidSave();
  switch (x.k) {
    case 'deliver': {
      const to: string | ObjectState = x.script
        ? x.script
        : (object(x.delivery.target) ?? invalidSave());
      const s =
        typeof to === 'string'
          ? (host.scripts.find(s => s.name === to) ?? invalidSave())
          : (host.route(to)?.s ?? null);
      const delivery = deliveryOf(x.delivery, s);
      if (typeof to !== 'string') {
        delivery.target = to;
        delivery.path = { after: false, from: to };
        delivery.at = null;
      }
      const record = delivery.fn
        ? 'call-value'
        : delivery.ballot
          ? 'decide'
          : x.delivery.request
            ? 'request'
            : 'deliver';
      return {
        line: () =>
          host.deliveryLine(
            record,
            delivery.id,
            typeof to === 'string' ? to : traceValue(to.handle.value),
            {
              name: delivery.message,
              args: delivery.args,
              ...(Object.keys(delivery.limits).length
                ? { limits: delivery.limits }
                : {}),
            },
            delivery.fn,
          ),
        action: { k: 'delivery', to, state: s, delivery },
      };
    }
    case 'settle': {
      if (x.with.k === 'answer') {
        const { value, fuel } = x.with;
        return {
          line: recordLine(
            'answer',
            [x.id],
            [
              ['value', traceValue(value)],
              ['fuel', fuel ? String(fuel) : null],
            ],
            true,
          ),
          action: { k: 'answer', id: x.id, value, fuel },
        };
      }
      const error = failOf(x.with);
      const detail = x.with.k === 'broken' ? x.with.detail : undefined;
      return {
        line: recordLine(
          'fail',
          [x.id],
          [['error', traceValue(host.failMap(error))]],
          true,
        ),
        action: {
          k: 'fail',
          id: x.id,
          error,
          ...(detail === undefined ? {} : { detail }),
        },
      };
    }
    case 'settlement': {
      const settlement: Settlement =
        x.how === 0
          ? { answer: x.with.k === 'answer' ? x.with.value : invalidSave() }
          : x.how === 1
            ? { fail: failOf(x.with) ?? invalidSave() }
            : x.how === 2
              ? { reissue: true }
              : { adopt: true };
      return {
        line: host.settleLine(x.id, settlement),
        action: { k: 'settle', id: x.id, settlement },
      };
    }
    case 'set parent': {
      const child = object(x.object) ?? invalidSave();
      const up = object(x.parent);
      return {
        line: recordLine(
          'set-parent',
          [],
          [
            ['object', traceValue(child.handle.value)],
            ['parent', up ? traceValue(up.handle.value) : 'nothing'],
          ],
          true,
        ),
        action: { k: 'set-parent', child, up },
      };
    }
    case 'hold target':
    case 'release target':
    case 'cancel target':
    case 'retire target': {
      const state = object(x.object) ?? invalidSave();
      const control =
        x.k === 'hold target'
          ? 'hold'
          : x.k === 'release target'
            ? 'release'
            : x.k === 'cancel target'
              ? 'cancel'
              : 'retire';

      return {
        line: recordLine(
          control + '-target',
          [],
          [
            ['object', traceValue(state.handle.value)],
            ['blocked', x.blocked ? 'yes' : null],
          ],
          true,
        ),
        action: { k: 'target', control, state, blocked: x.blocked },
      };
    }
    case 'dispose': {
      const state = object(x.object) ?? invalidSave();
      return {
        line: recordLine(
          'dispose',
          [],
          [['object', traceValue(state.handle.value)]],
          true,
        ),
        action: { k: 'dispose', state },
      };
    }
    case 'broadcast': {
      const action: Extract<InputAction, { k: 'broadcast' }> = {
        k: 'broadcast',
        id: `b${x.id}`,
        m: {
          name: x.message,
          args: x.args,
          ...(x.limits
            ? {
                limits: Object.fromEntries(
                  Object.entries(x.limits).filter(([, v]) => v !== undefined),
                ) as LimitOverride,
              }
            : {}),
        },
        ...(x.decision ? { decision: decisionOf(`b${x.id}`, true) } : {}),
      };
      return { action, line: () => host.broadcastLine(action) };
    }
    case 'revoke':
      return {
        line: recordLine('revoke', [x.script], [['grant', x.grant]], true),
        action: { k: 'revoke', name: x.script, grant: x.grant },
      };
    case 'cancel run':
      return {
        urgent: true,
        line: recordLine('cancel-run', [x.run], [], true),
        action: { k: 'cancel-run', name: scriptOfRun(x.run), id: x.run },
      };
    case 'rewind run':
      return {
        urgent: true,
        line: recordLine('rewind-run', [x.run], [], true),
        action: { k: 'rewind-run', name: scriptOfRun(x.run), id: x.run },
      };
    case 'stop':
      return {
        urgent: true,
        line: recordLine(
          'stop',
          [x.script],
          [['reason', JSON.stringify(x.reason)]],
          true,
        ),
        action: { k: 'stop', name: x.script, reason: x.reason },
      };
    case 'cancel delivery':
    case 'cancel broadcast': {
      const id =
        x.k === 'cancel delivery' ? `d${x.delivery}` : `b${x.broadcast}`;
      return {
        line: recordLine('cancel-delivery', [id], [], true),
        action: { k: 'cancel-delivery', id },
      };
    }
  }
};

const discardDecision = (
  host: GroupRestoreHost,
  delivery: Delivery,
  script: string,
  run?: string,
) => {
  const ballot = delivery.ballot;
  if (!ballot || ballot.result) {
    return;
  }
  ballot.result = {
    verdict: 'undecided',
    undecided: { script, ...(run ? { run } : {}), outcome: 'cancelled' },
  };
  ballot.decision.discarded = true;
  if (!host.discardedDecisions.includes(ballot.decision)) {
    host.discardedDecisions.push(ballot.decision);
  }
};

const knownCode = (host: GroupRestoreHost): Set<object> => {
  const known = new Set<object>();
  const work: Code[] = host.scripts.flatMap(s => s.loaded.units);
  while (work.length) {
    const code = work.pop()!;
    if (!known.has(code)) {
      known.add(code);
      work.push(...code.libraries.values());
    }
  }
  return known;
};

const reloadRestored = (
  host: GroupRestoreHost,
  s: ScriptState,
  keepMailbox: boolean,
) => {
  const runs = host.runsOf(s);
  const mailbox = s.queue.filter((q): q is Delivery => !('run' in q));
  // A kept mailbox goes to the new code, its Decisions still open.
  const messages = keepMailbox ? [] : mailbox;
  const pendingCalls: string[] = [];
  for (const r of runs) {
    host.accumulateRunCosts(s, r.run);
    pendingCalls.push(
      ...r.run.discard('stopped', r.parked || r.resuming || r.cleanupReady),
    );
    host.forgetWait(s, r);
    discardDecision(host, r.delivery, s.name, r.id);
  }
  for (const d of messages) {
    discardDecision(host, d, s.name);
  }
  s.queue = keepMailbox ? mailbox : [];
  if (!s.stopped) {
    host.reportStop(s, 'reload', runs, messages, pendingCalls, null);
  }
  s.stopped = false;
  delete s.stopReason;
  return {
    runs: runs.map(r => r.id),
    messages: messages.flatMap(d => (d.id ? [d.id] : [])),
    pendingCalls,
  };
};

const detachedRequest: NonNullable<Delivery['request']> = {
  resolve: () => {},
  reject: () => {},
};

/** A Script's or Run's limits, in `limits.toml` order. */
const limitsOf = (values: readonly number[]): Limits => {
  if (values.length !== limitNames.length) {
    invalidSave();
  }
  return Object.fromEntries(
    limitNames.map((name, i) => [name, values[i]!]),
  ) as Limits;
};

/**
 * A Run a restore only discards: its costs, its Delivery and what it waits
 * on, so its calls are abandoned, without its code positions.
 */
/** Runs a restore built only to discard. */
const skimmed = new WeakSet<Running>();

const skimRun = (
  rec: RunRecord<Value>,
  s: ScriptState,
  delivery: Delivery,
  callId: (i: number) => string,
): Running => {
  const run = new Run(
    s.loaded,
    s.loaded.unit.bodies[0]!,
    [],
    limitsOf(rec.limits),
  );
  const r = run.savedState();
  r.id = rec.id;
  r.frames = [];
  r.fuel = rec.fuel;
  r.alloc = rec.alloc;
  r.calls = rec.calls;
  r.segmentBase = [...(rec.segmentBase ?? s.loaded.variables)];
  r.cancellationAbandons = [...rec.abandoned];
  const w = rec.waiting;
  if (w?.call !== undefined) {
    r.suspended = {
      k: 'ask',
      call: {
        id: callId(w.call),
        opName: `${w.grant}.${w.operation}`,
      } as CallContext,
      abort: new AbortController(),
      ms: 0,
    };
  } else if (w?.id) {
    r.suspended = { k: 'send', id: w.id, to: '', message: '', args: [] };
  } else if (w) {
    r.suspended = { k: 'wait', us: 0n };
  }
  if (rec.join) {
    const members = rec.join.members.map((m): Member => ({
      id: m.waited.id,
      call: null,
      abort: m.waited.call === undefined ? null : new AbortController(),
      ms: 0,
      at: 0n,
      site: { frame: undefined as unknown as Frame, pc: m.start },
      ...(m.with.k === 'answer' || m.with.k === 'reply'
        ? { answer: m.with.value }
        : {}),
    }));
    r.join = {
      frame: undefined as unknown as Frame,
      members,
      mode: rec.join.mode,
      start: rec.join.start,
    };
    if (!w && rec.suspendedAt === 'join-end' && !rec.continuing) {
      r.suspended = { k: 'join', mode: rec.join.mode, members };
    }
  }
  run.restoreState(r);
  return {
    id: rec.id,
    delivery,
    run,
    resuming: rec.resumeWith.k !== 'none',
    ...(rec.parked ? { parked: true } : {}),
  };
};

/** The calls and replies a saved Run waits on, as a variables-only restore abandons them. */
const awaitedCallIds = (
  rec: RunRecord<Value>,
  calls: readonly { id: string }[],
): string[] => {
  const ids: string[] = [];
  const w = rec.waiting;
  if (w) {
    if (w.call !== undefined) {
      ids.push(calls[w.call]!.id);
    } else if (w.id) {
      ids.push(w.id);
    }
  }
  if (
    rec.join &&
    rec.suspendedAt === 'join-end' &&
    !rec.continuing &&
    !expiredJoin(rec)
  ) {
    for (const m of rec.join.members) {
      if (m.pending) {
        ids.push(m.waited.id);
      }
    }
  }
  return ids;
};
