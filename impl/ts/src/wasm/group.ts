// A Group on its own guest, behind talk.ts's Group and Script interfaces.
// The guest owns scheduling, Runs, Fuel and the Trace; Grant bindings, Host
// Objects' natives, Operation functions, lifecycle hooks and futures stay
// here, as chapter 9's message layer rules say.
import { isMusicalClock, MUSICAL_CLOCK } from '../standard-capabilities';
import { type Call, type CapabilityDef, type Grant } from '../capabilities';
import { fromBase64, toBase64 } from '../base64';
import { invoke, type Group, type Script } from '../embedding';
import { parseInstant } from '../dates';
import { HostError } from '../errors';
import { limitDefaults } from '../generated/machine';
import type {
  CancelCausalWorkResult,
  CancellationOptions,
  CarryOver,
  Counters,
  Deciding,
  Inspection,
  LiveRun,
  LoadOptions,
  Message,
  PendingCall,
  PumpOptions,
  PumpResult,
  PumpedRequest,
  Report,
  Requested,
  RestoreOptions,
  RestoreResult,
  RunView,
  Settlement,
} from '../group';
import type { Library } from '../library';
import {
  makeObject,
  rebindObject,
  type HostObject,
  type ObjectKind,
  type ObjectState,
} from '../objects';
import { requireArgs, type Value } from '../values';
import { binaryValues, decode, encode, encodeAll, type Codec } from './codec';
import {
  decodeJsonView,
  encodeJsonMessage,
  type JsonMessage,
} from './envelope-json';
import { WasmBatchReload } from './batch-reload';
import { WasmExchange } from './exchange';
import type { Session } from './session';
import {
  boolOf,
  entriesOf,
  field,
  listOf,
  plain,
  textOf,
  textsOf,
  type Frame,
  type Json,
} from './wire';

/** What a Group needs of the Core that made it. */
export type GroupCore = {
  /** Compiles a Library and its imports into a guest, once each. */
  install(session: Session, library: Library): void;
  kind(name: string): ObjectKind | undefined;
  /**
   * Compiles a Library again against other imports, with the declarations
   * it was compiled with, as a Library replacement recompiles a dependant.
   */
  recompile(library: Library, imports: Library[]): Library;
  /** A guest with every definition the Core knows available to declare. */
  session(): Session;
};

export type GroupOptions = {
  /** From `musicalClockCapability`; every Script holds it as `musical-clock`. */
  musicalClock?: CapabilityDef<unknown>;
  name: string;
  onReady?(): void;
  /** The `random` generator's seed, 0 to 2⁶⁴ − 1; 0 when omitted. */
  seed?: bigint;
  trace?: (line: string) => void;
};

const key = (kind: string, id: string) => `${kind}\u0000${id}`;
const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((x, i) => x === b[i]);
const bytesFrame = (b: Uint8Array): Frame => ({ $bytes: toBase64(b) });
const bytesOfFrame = (j: Json | undefined): Uint8Array =>
  fromBase64(textOf(field(j, '$bytes')) ?? '') ?? new Uint8Array();

/** A handle for calls addressed to one Script. */
export class WasmScript implements Script {
  constructor(
    private readonly group: WasmGroup,
    readonly name: string,
  ) {}
  grants(): Record<string, string[]> {
    const ok = this.group.worker('grants', { script: this.name });
    return Object.fromEntries(
      entriesOf(ok).map(([name, ops]) => [name, textsOf(ops)]),
    );
  }
  counters(): Counters {
    return plain(
      this.group.worker('counters', { script: this.name }),
    ) as Counters;
  }
  deliver(m: Message): string {
    return this.group.queue('deliver', { to: { script: this.name } }, m);
  }
  request(m: Message, o?: CancellationOptions): Requested {
    return this.group.ask({ to: { script: this.name } }, m, o);
  }
  requestPump(
    m: Message,
    now: bigint,
    o?: PumpOptions & CancellationOptions,
  ): PumpedRequest {
    return this.group.combined(
      'request-pump',
      () => ({
        to: { script: this.name },
        message: this.group.messageFrame(m, 'requestPump'),
      }),
      now,
      o,
    );
  }
  /** Queued. A Request for the answer only; use `request` for its id or a signal. */
  invoke(name: string, ...args: Value[]): Promise<Value> {
    return invoke(this, name, args);
  }
  decide(m: Message, o?: CancellationOptions): Deciding {
    return this.group.decision({ to: { script: this.name } }, m, o);
  }
  reload(
    source: string,
    carry: CarryOver,
    o?: { keepMailbox?: boolean },
  ): Report[] {
    return this.group.lifecycle('reload', {
      script: this.name,
      source,
      carry,
      keepMailbox: o?.keepMailbox,
    });
  }
  extend(source: string): void {
    this.group.worker('extend', { script: this.name, source });
  }
  stop(reason: string): void {
    this.group.control('stop', { script: this.name, reason });
  }
  cancelRun(runId: string): void {
    this.group.control('cancel-run', { script: this.name, run: runId });
  }
  rewindRun(runId: string): void {
    this.group.control('rewind-run', { script: this.name, run: runId });
  }
  revoke(grantName: string): void {
    this.group.control('revoke', { script: this.name, grant: grantName });
  }
}

export class WasmGroup implements Group {
  readonly name: string;
  readonly #core: GroupCore;
  readonly #session: Session;
  readonly #batch: WasmBatchReload;
  readonly #exchange: WasmExchange;
  readonly #scripts = new Map<string, WasmScript>();
  /** Each Script's Grants, by the name it uses. */
  readonly #bindings = new Map<string, Map<string, Grant<unknown>>>();
  readonly #objects = new Map<string, ObjectState>();
  #restoring: RestoreOptions | null = null;
  /** The Libraries the Host gave or `libraries()` made, by name, latest last. */
  readonly #libraries = new Map<string, Library>();
  readonly #codec: Codec;
  /** The Group's musical clock, granted to every Script as `musical-clock`. */
  #musicalClock: Grant<unknown> | undefined;

  /** @internal Made by WasmCore. */
  constructor(
    core: GroupCore,
    o: GroupOptions,
    restoring?: { options: RestoreOptions; save: Uint8Array },
  ) {
    if (o.musicalClock !== undefined) {
      if (!isMusicalClock(o.musicalClock)) {
        throw new HostError(
          'invalid value',
          'A musical clock comes from musicalClockCapability',
        );
      }
      this.#musicalClock = o.musicalClock.grant('all', undefined);
    }
    this.#core = core;
    this.name = o.name;
    this.#session = core.session();
    const objects = this.#objects;
    this.#codec = {
      identity: this,
      object: (kind, id) => objects.get(key(kind, id))?.handle,
    };
    this.#session.bind(binaryValues(this.#codec));
    this.#exchange = new WasmExchange({
      group: this,
      name: this.name,
      session: this.#session,
      codec: this.#codec,
      trace: o.trace,
      onReady: o.onReady,
      grantOf: (script, name) => this.#grantOf(script, name),
      resolve: need => this.#resolve(need),
    });
    this.#batch = new WasmBatchReload(this.#exchange, this.#codec);
    if (!restoring) {
      this.#session.exchange('new-group', {
        group: this.name,
        name: this.name,
        trace: !!o.trace,
        // Integers at or past 2⁵³ cross as decimal text.
        seed:
          o.seed === undefined
            ? undefined
            : o.seed < 2n ** 53n && o.seed >= 0n
              ? Number(o.seed)
              : o.seed.toString(),
      });
    }
  }

  // ---------------------------------------------------------------------
  // Exchange delegation (internal, shared with WasmScript)
  // ---------------------------------------------------------------------

  /** @internal */
  send(
    m: string,
    fields: Record<string, Frame | undefined> = {},
    receive?: (packet: Json) => void,
  ): Json {
    return this.#exchange.send(m, fields, receive);
  }

  /** @internal */
  worker(m: string, fields: Record<string, Frame | undefined> = {}): Json {
    return this.#exchange.worker(m, fields);
  }

  /** @internal */
  messageFrame(m: Message, call: string): Frame {
    return this.#exchange.messageFrame(m, call);
  }

  /** @internal */
  queue(
    m: string,
    fields: Record<string, Frame | undefined>,
    message?: Message,
  ): string {
    return this.#exchange.queue(m, fields, message);
  }

  /** @internal */
  ask(
    to: Record<string, Frame>,
    m: Message,
    o?: CancellationOptions,
  ): Requested {
    return this.#exchange.ask(to, m, o);
  }

  /** @internal */
  decision(
    fields: Record<string, Frame>,
    m: Message,
    o?: CancellationOptions,
  ): Deciding {
    return this.#exchange.decision(fields, m, o);
  }

  /** @internal */
  control(m: string, fields: Record<string, Frame | undefined>): void {
    this.#exchange.control(m, fields);
  }

  /** @internal */
  lifecycle(m: string, fields: Record<string, Frame | undefined>): Report[] {
    return this.#exchange.lifecycle(m, fields);
  }

  /** @internal */
  combined(
    m: string,
    fields: () => Record<string, Frame | undefined>,
    now: bigint,
    o?: PumpOptions & CancellationOptions,
  ): PumpedRequest {
    return this.#exchange.combined(m, fields, now, o);
  }

  // ---------------------------------------------------------------------
  // Object and Grant lookups
  // ---------------------------------------------------------------------

  #grantOf(script: string, name: string) {
    return this.#bindings.get(script)?.get(name);
  }

  #target(to: HostObject): Frame {
    return { object: this.#held(to) };
  }

  // As the TS Core's held(): another Group's handle is refused here.
  #held(o: HostObject): Frame {
    if (this.#objects.get(key(o.kind.name, o.id))?.handle !== o) {
      throw new HostError('wrong group', `${o.value} isn't this Group's`);
    }
    return { $object: [o.kind.name, o.id] };
  }

  // Another Group's handle crosses as a placeholder the guest refuses as
  // `wrong group`, with its own refusal record.
  #objectRef(o: HostObject): Frame {
    const own = this.#objects.get(key(o.kind.name, o.id));
    return own?.handle === o
      ? { $object: [o.kind.name, o.id] }
      : { $object: ['', ''] };
  }

  // Restore asks for each saved Grant and Host Object once; registering a
  // Grant's declaration meanwhile is what restore-bindings-v1 allows.
  #resolve(need: Json): Record<string, Frame> {
    const o = this.#restoring!;
    const grants = listOf(field(need, 'grants')).map(pair => {
      const [script, name] = textsOf(pair);
      // The musical clock re-binds to the restored Group's own.
      const grant =
        name === MUSICAL_CLOCK ? this.#musicalClock : o.grants(script!, name!);
      if (!grant) {
        return null;
      }
      let scripts = this.#bindings.get(script!);
      if (!scripts) {
        scripts = new Map();
        this.#bindings.set(script!, scripts);
      }
      scripts.set(name!, grant);
      return this.#session.grant(grant);
    });
    const objects = listOf(field(need, 'objects')).map(pair => {
      const [kind, id] = textsOf(pair);
      const resolved = o.resolve(kind!, id!);
      const k = this.#core.kind(kind!);
      if (!resolved || !k) {
        return false;
      }
      this.#objects.set(key(kind!, id!), makeObject(k, id!, resolved.native));
      return true;
    });
    return { grants, objects };
  }

  // ---------------------------------------------------------------------
  // talk.ts's Group
  // ---------------------------------------------------------------------

  script(name: string): WasmScript | undefined {
    return this.#scripts.get(name);
  }

  scriptNames(): string[] {
    return [...this.#scripts.keys()];
  }

  /**
   * The user Libraries the guest holds, in add order. One a Library
   * replacement recompiled is compiled again here, against the Libraries
   * before it, so a restore can install it.
   */
  libraries(): Library[] {
    const held: Library[] = [];
    const now = new Map<string, Library>();
    for (const item of listOf(field(this.send('libraries'), 'libraries'))) {
      const name = textOf(field(item, 'name'))!;
      const identity = bytesOfFrame(field(item, 'identity'));
      let library = this.#libraries.get(name);
      if (!library) {
        throw new HostError('library mismatch', `${name} isn't known here`);
      }
      if (!sameBytes(library.identity, identity)) {
        library = this.#core.recompile(
          library,
          library.imports.map(l => now.get(l.name) ?? l),
        );
        if (!sameBytes(library.identity, identity)) {
          throw new HostError(
            'library mismatch',
            `${name} compiled differently`,
          );
        }
        this.#libraries.set(name, library);
      }
      now.set(name, library);
      held.push(library);
    }
    return held;
  }

  #grantHandles(grants: Readonly<Record<string, Grant<unknown>>>) {
    return Object.fromEntries(
      Object.entries(grants).map(([name, g]) => [name, this.#session.grant(g)]),
    );
  }

  load(o: LoadOptions): WasmScript {
    this.#session.syncKinds();
    const given = (o.grants ?? {}) as Record<string, Grant<unknown>>;
    if (Object.hasOwn(given, MUSICAL_CLOCK)) {
      throw new HostError(
        'invalid value',
        `${MUSICAL_CLOCK} is the Group's own Grant name`,
      );
    }
    const grants = this.#musicalClock
      ? { ...given, [MUSICAL_CLOCK]: this.#musicalClock }
      : given;
    // Each public option, one line to its catalogued field.
    const load: JsonMessage<'load'> = {
      name: o.name,
      source: o.source,
      grants: this.#grantHandles(grants),
      grantsAsUsed: o.grantsAsUsed,
      owner: o.owner ? this.#objectRef(o.owner) : undefined,
      objects: o.objects
        ? Object.fromEntries(
            Object.entries(o.objects).map(([n, h]) => [n, this.#objectRef(h)]),
          )
        : undefined,
      limits: { ...limitDefaults, ...o.limits },
      forbidSuspension: o.forbidSuspension || undefined,
    };
    const ok = this.worker('load', encodeJsonMessage('load', load));
    const name = textOf(field(ok, 'script')) ?? o.name;
    this.#bindings.set(name, new Map(Object.entries(grants)));
    const script = new WasmScript(this, name);
    this.#scripts.set(name, script);
    return script;
  }

  addLibrary(l: Library): void {
    this.#core.install(this.#session, l);
    this.worker('add-library', { identity: bytesFrame(l.identity) });
    this.#libraries.set(l.name, l);
  }

  replaceLibrary(
    l: Library,
    carry: CarryOver,
    o?: { keepMailbox?: boolean },
  ): Report[] {
    this.#core.install(this.#session, l);
    const reports = this.lifecycle('replace-library', {
      identity: bytesFrame(l.identity),
      carry,
      keepMailbox: o?.keepMailbox,
    });
    this.#libraries.set(l.name, l);
    return reports;
  }

  object<N>(
    kind: ObjectKind<N>,
    id: string,
    native: N,
    o?: { parent?: HostObject },
  ): HostObject<N> {
    if (this.#objects.has(key(kind.name, id))) {
      throw new HostError('duplicate object id', `${kind.name} ${id}`);
    }
    // The reactor sets a parent at once and refuses a disposed one (ADR 0152).
    const parent = o?.parent ? this.#held(o.parent) : undefined;
    this.#session.syncKinds();
    this.send('object', {
      kind: kind.name,
      id,
      ...(parent ? { parent } : {}),
    });
    const state = makeObject(kind, id, native);
    this.#objects.set(key(kind.name, id), state);
    return state.handle as HostObject<N>;
  }

  objectById(kind: string, id: string): HostObject | undefined {
    return this.#objects.get(key(kind, id))?.handle;
  }

  setParent(o: HostObject, parent: HostObject | undefined): void {
    this.control('set-parent', {
      object: this.#held(o),
      parent: parent ? this.#held(parent) : null,
    });
  }

  holdTarget(o: HostObject) {
    this.#targetControl('hold-target', o);
  }
  releaseTarget(o: HostObject) {
    this.#targetControl('release-target', o);
  }
  cancelTarget(o: HostObject) {
    this.#targetControl('cancel-target', o);
  }
  retireTarget(o: HostObject) {
    if (!this.#session.targetRetirement) {
      throw new Error('talk.wasm lacks target-retirement-v1');
    }
    this.control('retire-target', { object: this.#held(o) });
  }
  #targetControl(m: string, o: HostObject) {
    if (!this.#session.targetHolds) {
      throw new Error('talk.wasm lacks target-holds-v1');
    }
    this.control(m, { object: this.#held(o) });
  }
  dispose(o: HostObject): void {
    this.control('dispose', { object: this.#held(o) });
  }

  deliver(to: HostObject, m: Message): string {
    return this.queue('deliver', { to: this.#target(to) }, m);
  }

  request(to: HostObject, m: Message, o?: CancellationOptions): Requested {
    return this.ask({ to: this.#target(to) }, m, o);
  }

  requestPump(
    to: HostObject,
    m: Message,
    now: bigint,
    o?: PumpOptions & CancellationOptions,
  ): PumpedRequest {
    return this.combined(
      'request-pump',
      () => ({
        to: this.#target(to),
        message: this.messageFrame(m, 'requestPump'),
      }),
      now,
      o,
    );
  }

  callPump(
    fn: Value,
    args: Value[],
    now: bigint,
    o?: PumpOptions & CancellationOptions & { limits?: Message['limits'] },
  ): PumpedRequest {
    return this.combined(
      'call-pump',
      () => {
        requireArgs(args, 'callPump');
        return {
          fn: encode(this.#codec, fn),
          args: encodeAll(this.#codec, args),
          limits: o?.limits ? { ...o.limits } : undefined,
        };
      },
      now,
      o,
    );
  }

  broadcast(m: Message): string {
    return this.queue('broadcast', {}, m);
  }

  decide(to: HostObject, m: Message, o?: CancellationOptions): Deciding {
    return this.decision({ to: this.#target(to) }, m, o);
  }

  decideBroadcast(m: Message, o?: CancellationOptions): Deciding {
    return this.decision({ broadcast: true }, m, o);
  }

  call(
    fn: Value,
    args: Value[],
    o?: CancellationOptions & { limits?: Message['limits'] },
  ): Requested {
    requireArgs(args, 'call');
    const id = this.queue('call', {
      fn: encode(this.#codec, fn),
      args: encodeAll(this.#codec, args),
      limits: o?.limits ? { ...o.limits } : undefined,
    });
    return this.#exchange.waiting(id, o?.signal);
  }

  cancelCausalWork(ids: readonly string[]): CancelCausalWorkResult {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) {
      throw new HostError('invalid value');
    }
    if (!this.#session.causalWork) {
      throw new Error('talk.wasm lacks cancel-causal-work-v1');
    }
    return this.#exchange.cancelCausalWork(ids);
  }

  pump(now: bigint, o?: PumpOptions): PumpResult {
    return this.#exchange.pump(now, o);
  }

  save(): Uint8Array {
    return bytesOfFrame(field(this.worker('save'), 'save'));
  }

  fingerprint(): Uint8Array {
    return bytesOfFrame(field(this.worker('fingerprint'), 'fingerprint'));
  }

  /** The State Fingerprint (ADR 0142): the Group's save without its save id. */
  stateFingerprint(): Uint8Array {
    return bytesOfFrame(
      field(this.worker('state-fingerprint'), 'stateFingerprint'),
    );
  }

  preflightReload: Group['preflightReload'] = input =>
    this.#batch.preflight(input);
  prepareReload: Group['prepareReload'] = (plan, id) =>
    this.#batch.prepare(plan, id);
  reloadAttempt: Group['reloadAttempt'] = id => this.#batch.query(id);
  releaseReloadAttempt: Group['releaseReloadAttempt'] = id =>
    this.#batch.release(id);

  liveRuns(): LiveRun[] {
    if (!this.#session.liveRuns) {
      throw new Error('talk.wasm lacks live-runs-v1');
    }
    const ok = this.worker('live-runs', encodeJsonMessage('live-runs', {}));
    return decodeJsonView('live-run-list', ok).runs.map(
      ({ id, script, status, target }) => {
        if (
          (status !== 'parked' &&
            status !== 'preempted' &&
            status !== 'suspended' &&
            status !== 'ready') ||
          (target && target.length !== 2)
        ) {
          throw new Error('Invalid Live Run');
        }
        const row: LiveRun = { id, script, status };
        if (target) {
          row.target = [target[0]!, target[1]!];
        }
        return row;
      },
    );
  }

  inspect(): Inspection {
    const ok = this.worker('inspect', encodeJsonMessage('inspect', {}));
    const view = decodeJsonView('inspection', ok);
    return {
      ...(view.heldTargets?.length
        ? {
            heldTargets: view.heldTargets.map(
              ([kind, id]): [string, string] => [kind, textOf(id)!],
            ),
          }
        : {}),
      scripts: view.scripts.map(s => ({
        name: s.name,
        ...(s.disabledGrants?.length
          ? { disabledGrants: [...s.disabledGrants] }
          : {}),
        ...(s.forbidSuspension ? { forbidSuspension: true as const } : {}),
        vars: s.vars.map(
          ([name, v]) => [name, decode(this.#codec, v)] as [string, Value],
        ),
        runs: s.runs.map(r => ({
          id: r.id,
          status: r.status as RunView['status'],
          handler: r.handler,
          ...(r.wait !== undefined ? { wait: r.wait } : {}),
          ...(r.until !== undefined ? { until: parseInstant(r.until) } : {}),
          ...(r.calls ? { calls: [...r.calls] } : {}),
        })),
        mailbox: s.mailbox.map(item => ({
          ...(item.delivery !== undefined ? { delivery: item.delivery } : {}),
          ...(item.from !== undefined ? { from: item.from } : {}),
          message: {
            name: textOf(field(item.message, 'name'))!,
            args: listOf(field(item.message, 'args')).map(a =>
              decode(this.#codec, a),
            ),
          },
        })),
      })),
    };
  }

  settle(callId: string, s: Settlement): Call<unknown> | undefined {
    return this.#exchange.settle(callId, s);
  }

  // ---------------------------------------------------------------------
  // Restore
  // ---------------------------------------------------------------------

  /** @internal */
  restore(save: Uint8Array, o: RestoreOptions): RestoreResult {
    for (const l of o.libraries) {
      this.#core.install(this.#session, l);
      this.#libraries.set(l.name, l);
    }
    this.#session.syncKinds();
    this.#restoring = o;
    let ok: Json;
    try {
      ok = this.send('restore', {
        name: o.name,
        save: bytesFrame(save),
        libraries: o.libraries.map(l => bytesFrame(l.identity)),
        mismatch: o.onMismatch,
        keepMailbox: o.keepMailbox,
        trace: !!o.trace,
      });
    } finally {
      this.#restoring = null;
    }
    for (const name of textsOf(field(ok, 'scripts'))) {
      this.#scripts.set(name, new WasmScript(this, name));
      if (!this.#bindings.has(name)) {
        this.#bindings.set(name, new Map());
      }
    }
    // Disposed Host Objects need handles too, as restored natives.
    for (const pair of listOf(field(ok, 'objects'))) {
      const [kind, id] = textsOf(pair);
      const k = this.#core.kind(kind!);
      if (k && !this.#objects.has(key(kind!, id!))) {
        this.#objects.set(key(kind!, id!), makeObject(k, id!, undefined));
      }
    }
    const pending: PendingCall[] = listOf(field(ok, 'pending')).map(p => {
      const id = textOf(field(p, 'call'))!;
      this.#exchange.recordRestored(id, p);
      const script = textOf(field(p, 'script'))!;
      const grant = textOf(field(p, 'grant'))!;
      return {
        id,
        script,
        grant,
        operation: {
          capability:
            this.#grantOf(script, grant)?.capability.name ??
            textOf(field(p, 'capability')) ??
            '',
          operation: textOf(field(p, 'operation'))!,
        },
        args: listOf(field(p, 'args')).map(a => decode(this.#codec, a)),
      };
    });
    return {
      reports: this.#exchange.reports(ok),
      variablesOnly: boolOf(field(ok, 'variablesOnly')) ?? false,
      reloaded: textsOf(field(ok, 'reloaded')),
      pending,
      discardedRuns: textsOf(field(ok, 'discardedRuns')),
      disposed: listOf(field(ok, 'disposed')).map(
        d => textsOf(d) as [string, string],
      ),
      droppedMessages: textsOf(field(ok, 'droppedMessages')),
      abandonedCalls: textsOf(field(ok, 'abandonedCalls')),
    };
  }

  // ---------------------------------------------------------------------
  // Facade-only
  // ---------------------------------------------------------------------

  /** This Group's guest linear memory, in bytes. */
  memoryBytes(): number {
    return this.#session.transport.memoryBytes();
  }

  /** @internal Rebinds a restored handle's native, as the TS Core does. */
  rebind(o: HostObject, native: unknown): void {
    const state = this.#objects.get(key(o.kind.name, o.id));
    if (state) {
      rebindObject(state, native);
    }
  }
}

export { bytesFrame, bytesOfFrame };
