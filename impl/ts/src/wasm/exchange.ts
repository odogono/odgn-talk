// Client-side Message Layer settlement and callback state machine for one
// WasmGroup: future/pending tables, side-channel detail maps, need dispatch,
// report decoding, and the combined admission/Pump cancellation race machine.
// Mirrors Zig's exchange.zig (ADR 0127) on the Host side.
import {
  type Call,
  type ChargeRequest,
  type ChargeResult,
  type EffectResult,
  type Grant,
  type ReleaseReason,
  type SegmentLifecycle,
  type ValueOperation,
} from '../capabilities';
import {
  deferPump,
  pauseDriving,
  resumeDriving,
  refreshDeadline,
} from '../driver-deadline';
import { CallMeter } from '../call-meter';
import { formatInstant, parseInstant } from '../dates';
import type { Group } from '../embedding';
import {
  HostError,
  ScriptError,
  hostDetail,
  scriptError,
  sendFailed,
  type HostErrorCode,
} from '../errors';
import type {
  CancellationOptions,
  Decided,
  Deciding,
  EffectFailure,
  Message,
  PumpOptions,
  PumpResult,
  PumpedRequest,
  Report,
  Requested,
  Settlement,
} from '../group';
import type { HostObject } from '../objects';
import { trackOperation } from '../operation-promises';
import { runEffectHook } from '../segment-participant';
import { nothing, requireArgs, Value } from '../values';
import { decode, encode, encodeAll, type Codec } from './codec';
import { InstanceLostError } from './reactor';
import type { Session } from './session';
import {
  boolOf,
  field,
  has,
  intOf,
  listOf,
  plain,
  Raw,
  textOf,
  textsOf,
  type Frame,
  type Json,
} from './wire';

/** What `WasmExchange` needs of the Group whose guest it drives. */
export type WasmExchangeHost = {
  readonly codec: Codec;
  grantOf(script: string, name: string): Grant<unknown> | undefined;
  readonly group: Group;
  readonly name: string;
  readonly onReady?: () => void;
  resolve(need: Json): Record<string, Frame>;
  readonly session: Session;
  readonly trace?: (line: string) => void;
};

type Waiting = {
  reject(e: unknown): void;
  resolve(v: Value): void;
};
type Deciding_ = {
  reject(e: unknown): void;
  resolve(d: Decided): void;
  sealed: boolean;
};
type Pending = {
  abort: AbortController;
  // Answering after abandonment, or once the Run ends, does nothing.
  live: boolean;
  queued?: boolean;
  starting?: boolean;
};

// LimitReached is the TS Core's class; its name is checked, as instanceof
// is kept to Error classes here.
const isLimitReached = (error: unknown) =>
  error instanceof Error && error.name === 'LimitReached';
const propertyFailure = (details: string[], detail: string) => {
  details.push(detail);
  return { hostError: detail };
};

// A `run end` report's error map as the Core gave it, for a Request's
// `send failed` rejection.
const errorMaps = new WeakMap<object, Value>();

export class WasmExchange {
  readonly #host: WasmExchangeHost;
  readonly #requests = new Map<string, Waiting>();
  readonly #decisions = new Map<string, Deciding_>();
  readonly #runs = new Map<string, string>();
  readonly #calls = new Map<string, Pending>();
  /** Each queued charge request's future, until a Pump reports it. */
  readonly #charges = new Map<string, (result: ChargeResult) => void>();
  // Host-side detail the guest doesn't carry, for the reports it writes.
  readonly #failureDetails = new Map<string, string>();
  #propertyDetails: string[] = [];
  readonly #effectDetails = new Map<string, string>();
  /** Calls a restore left pending, until the first Pump. */
  readonly #restored = new Map<string, Json>();
  #exchanging = 0;
  #combining = false;
  /** Answers given while their call was starting, sent once the exchange ends. */
  #deferred: (() => void)[] = [];

  constructor(host: WasmExchangeHost) {
    this.#host = host;
  }

  // ---------------------------------------------------------------------
  // The conversation
  // ---------------------------------------------------------------------

  /** One exchange for this Group, its needs answered here. */
  send(
    m: string,
    fields: Record<string, Frame | undefined> = {},
    receive?: (packet: Json) => void,
  ): Json {
    this.#exchanging++;
    try {
      return this.#host.session.exchange(
        m,
        { group: this.#host.name, ...fields },
        (need, packet) => this.#need(need, packet),
        (packet, sent) => {
          receive?.(packet);
          this.#observe(packet, sent);
        },
      );
    } finally {
      this.#exchanging--;
      if (!this.#exchanging && this.#deferred.length) {
        const deferred = this.#deferred;
        this.#deferred = [];
        for (const settle of deferred) {
          settle();
        }
      }
    }
  }

  /**
   * A worker call. Made from a callback, the guest refuses it as
   * `reentrant call`, with its refusal record, as the in-process Core does.
   */
  worker(m: string, fields: Record<string, Frame | undefined> = {}): Json {
    if (this.#combining) {
      throw new HostError('reentrant call');
    }
    if (m === 'live-runs') {
      if (this.#exchanging) {
        throw new HostError('reentrant call');
      }
      // No declaration sync, callback dispatch or flushing deferred answers.
      return this.#host.session.exchange(m, {
        group: this.#host.name,
        ...fields,
      });
    }
    this.#host.session.syncKinds();
    return this.send(m, fields);
  }

  checkBatch() {
    if (!this.#host.session.batchReload) {
      throw new Error('talk.wasm lacks batch-reload-v1');
    }
    if (this.#exchanging || this.#combining) {
      throw new HostError('reentrant call');
    }
  }

  batch(m: string, fields: Record<string, Frame | undefined>): Json {
    this.checkBatch();
    return this.send(m, fields);
  }

  #deferredReady = 0;
  pause() {
    pauseDriving(this.#host.group);
  }
  resume() {
    resumeDriving(this.#host.group);
    const { onReady } = this.#host;
    if (onReady) {
      for (let i = 0; i < this.#deferredReady; i++) {
        queueMicrotask(onReady);
      }
    }
    this.#deferredReady = 0;
  }

  /** Queued controls, which make the Group runnable. */
  control(m: string, fields: Record<string, Frame | undefined>): void {
    this.send(m, fields);
    this.ready();
  }

  ready(): void {
    const onReady = this.#host.onReady;
    if (!onReady) {
      return;
    }
    if (deferPump(this.#host.group)) {
      this.#deferredReady++;
      return;
    }
    // As in the TS Core, inputs queued during a Pump notify after it returns.
    if (this.#exchanging || this.#combining) {
      queueMicrotask(onReady);
    } else {
      onReady.call(this.#host.group);
    }
  }

  #observe(packet: Json, m: string) {
    // `abandoned` beside an interim need, with abandoned-before-needs-v1,
    // or in the final reply of a Pump or lifecycle worker.
    this.#abandon(textsOf(field(packet, 'abandoned')));
    const ok = field(packet, 'ok');
    if (
      m === 'pump' ||
      m === 'request-pump' ||
      m === 'call-pump' ||
      m === 'reload' ||
      m === 'cancel-causal-work' ||
      m === 'replace-library'
    ) {
      this.#abandon(textsOf(field(ok, 'abandoned')));
    }
    const trace = this.#host.trace;
    if (!trace) {
      return;
    }
    const lines = [...textsOf(field(packet, 'trace'))];
    // A Grants reply is a name-to-Operations map, and `trace` a legal name.
    if (m !== 'grants') {
      lines.push(...textsOf(field(ok, 'trace')));
    }
    for (const line of lines) {
      try {
        trace.call(this.#host.group, line);
      } catch (error) {
        // Publication is already committed. Continue delivering its suffix.
        if (m !== 'publish-reload') {
          throw error;
        }
      }
    }
  }

  #abandon(ids: string[]) {
    for (const id of ids) {
      this.#restored.delete(id);
      const pending = this.#calls.get(id);
      if (pending) {
        this.#calls.delete(id);
        pending.live = false;
        pending.abort.abort();
      }
    }
  }

  // ---------------------------------------------------------------------
  // Needs
  // ---------------------------------------------------------------------

  #need(need: Json, _packet: Json): Record<string, Frame> {
    switch (textOf(field(need, 'm'))) {
      case 'op':
        return this.#operation(need);
      case 'prop':
        return this.#property(need);
      case 'effect':
        return this.#effect(need);
      case 'release':
        this.#release(need);
        return {};
      case 'resolve':
        return this.#host.resolve(need);
      // crossing-trace-v1: the records came beside this need, and are out.
      case 'trace':
        return {};
      default:
        throw new InstanceLostError(
          `Unsupported need ${textOf(field(need, 'm')) ?? ''}`,
        );
    }
  }

  #failure(e: ScriptError): Frame {
    return {
      code: e.code,
      message: e.message || undefined,
      data:
        Value.isValue(e.data) && e.data.kind === 'map'
          ? encode(this.#host.codec, e.data)
          : undefined,
    };
  }

  #callOf(
    need: Json,
    grant: Grant<unknown>,
    pending: Pending,
    charge: (fuel: number) => void,
  ): Call<unknown> {
    const id = textOf(field(need, 'call'))!;
    const scope = textOf(field(need, 'scope'));
    const delivery = textOf(field(need, 'delivery'));
    return Object.freeze({
      group: this.#host.group,
      id,
      scriptName: textOf(field(need, 'script'))!,
      runId: textOf(field(need, 'run'))!,
      grantName: textOf(field(need, 'grant'))!,
      segmentId: textOf(field(need, 'segment'))!,
      ...(scope ? { scopeName: scope } : {}),
      automatic: boolOf(field(need, 'automatic')) ?? false,
      ...(delivery ? { delivery } : {}),
      binding: grant.binding,
      now: parseInstant(textOf(field(need, 'now'))!),
      signal: pending.abort.signal,
      charge,
      requestCharge: (fuel: number) => this.#requestCharge(id, fuel),
      answer: (v: Value, late?: { fuel: number }) =>
        this.#settleCall(id, pending, 'answer', {
          value: encode(this.#host.codec, v),
          fuel: late?.fuel,
        }),
      // Anything but a ScriptError fails as `host error`, with no error map.
      fail: (e: ScriptError) =>
        this.#settleCall(id, pending, 'fail', {
          error: e instanceof ScriptError ? this.#failure(e) : undefined,
        }),
    });
  }

  // The guest validates and records the request; an amount that isn't a
  // whole number reaches it as the `invalid` sentinel, as natively.
  #requestCharge(call: string, fuel: number): ChargeRequest {
    const ok = this.send('request-charge', {
      call,
      fuel: Number.isSafeInteger(fuel) ? fuel : 'invalid',
    });
    const id = textOf(field(ok, 'request'))!;
    const result = new Promise<ChargeResult>(resolve => {
      this.#charges.set(id, resolve);
    });
    this.ready();
    return { id, result };
  }

  #settleCall(
    id: string,
    pending: Pending,
    m: 'answer' | 'fail',
    fields: Record<string, Frame | undefined>,
  ) {
    // The guest learns the call started only from this callback's result.
    if (pending.starting) {
      if (!pending.queued) {
        pending.queued = true;
        this.#deferred.push(() => this.#settleCall(id, pending, m, fields));
      }
      return;
    }
    // Once the call isn't pending, the guest records the answer as late
    // and ignores it, as the TS Core does.
    try {
      this.send(m, { call: id, ...fields });
    } catch (error) {
      // A late answer is recorded and ignored, as natively.
      if (!(error instanceof HostError) || error.code !== 'unknown call') {
        throw error;
      }
    }
    pending.live = false;
    this.#calls.delete(id);
    this.ready();
  }

  #operation(need: Json): Record<string, Frame> {
    const id = textOf(field(need, 'call'))!;
    const grant = this.#host.grantOf(
      textOf(field(need, 'script'))!,
      textOf(field(need, 'grant'))!,
    );
    const name = textOf(field(need, 'operation'))!;
    const op = grant?.capability.operations.get(name);
    if (!grant || !op || !grant.ops.has(name)) {
      const detail = `No Operation ${name} for ${textOf(field(need, 'grant'))}`;
      this.#failureDetails.set(id, detail);
      return { hostError: detail, charged: 0 };
    }
    let args: Value[];
    try {
      args = listOf(field(need, 'args')).map(a => decode(this.#host.codec, a));
    } catch (error) {
      this.#failureDetails.set(id, hostDetail(error));
      return { hostError: hostDetail(error), charged: 0 };
    }
    const automatic = boolOf(field(need, 'automatic')) ?? false;
    const left = intOf(field(need, 'fuelLeft'));
    // The Zig Core said how much Fuel is left; it spends what was charged.
    const meter = new CallMeter(
      (fuel, charged) => left === undefined || charged + fuel <= left,
    );
    const pending: Pending = {
      abort: new AbortController(),
      live: true,
      starting: true,
    };
    const call = this.#callOf(need, grant, pending, meter.charge);
    const out: Record<string, Frame> = {};
    try {
      out.charged = 0;
      const invoke = () =>
        this.#invoke(op as ValueOperation<unknown>, call, args, pending);
      // Automatic abandonment can't charge: its window never opens.
      const result = automatic ? invoke() : meter.starting(invoke);
      if (meter.refused) {
        out.limit = true;
      } else if (op.mode === 'suspending') {
        out.started = true;
      } else if (op.mode === 'fire-and-forget') {
        out.done = true;
      } else {
        try {
          out.result = encode(this.#host.codec, result!);
        } catch (error) {
          out.hostError = hostDetail(error);
        }
      }
    } catch (error) {
      if (meter.refused || isLimitReached(error)) {
        out.limit = true;
      } else if (error instanceof ScriptError) {
        try {
          out.fail = this.#failure(error);
        } catch (encodeError) {
          out.hostError = hostDetail(encodeError);
        }
      } else {
        out.hostError = hostDetail(error);
      }
    } finally {
      pending.starting = false;
    }
    out.charged = meter.charged;
    if (typeof out.hostError === 'string') {
      this.#failureDetails.set(id, out.hostError);
    }
    if (op.mode === 'suspending' && out.started) {
      if (pending.live) {
        this.#calls.set(id, pending);
      }
    } else {
      pending.live = false;
    }
    return out;
  }

  #invoke(
    op: ValueOperation<unknown>,
    call: Call<unknown>,
    args: Value[],
    _pending: Pending,
  ): Value | undefined {
    switch (op.mode) {
      case 'immediate':
        return op.do(call, ...args);
      case 'fire-and-forget':
        op.fire(call, ...args);
        return undefined;
      case 'suspending':
        if (op.start) {
          op.start(call, ...args);
          return undefined;
        }
        // An answer the Host can't send, such as another Group's Value,
        // fails the call instead.
        // Tracked as the TS Core tracks it, so a driver's close waits for it.
        trackOperation(
          this.#host.group,
          call,
          op.run!(call, ...args)
            .then(v => call.answer(v))
            .catch((error: unknown) => call.fail(error as ScriptError)),
        );
        return undefined;
    }
  }

  #property(need: Json): Record<string, Frame> {
    const ref = field(field(need, 'object'), '$object');
    const [kind, id] = textsOf(ref);
    const object = this.#host.codec.object(kind!, id!);
    const name = textOf(field(need, 'prop'))!;
    const details = this.#propertyDetails;
    if (has(need, 'op')) {
      return this.#collection(need, object, kind!, id!);
    }
    const prop = object?.kind.props.get(name);
    if (!object || !prop) {
      return propertyFailure(details, `No property ${name} on ${kind} ${id}`);
    }
    try {
      if (has(need, 'value')) {
        if (!prop.set) {
          return propertyFailure(details, `${name} is read-only`);
        }
        prop.set(object, decode(this.#host.codec, field(need, 'value')));
        return { ok: true };
      }
      return { value: encode(this.#host.codec, prop.get(object)) };
    } catch (error) {
      if (error instanceof ScriptError) {
        return { fail: this.#failure(error) };
      }
      return propertyFailure(details, hostDetail(error));
    }
  }

  // An Object Collection callback: the `prop` need named `elements`, with
  // its `op` and, for `at` and `find`, its `selector` (#1143).
  #collection(
    need: Json,
    object: HostObject | undefined,
    kind: string,
    id: string,
  ): Record<string, Frame> {
    const details = this.#propertyDetails;
    const elements = object?.kind.elements;
    if (!object || !elements) {
      return propertyFailure(details, `No collection on ${kind} ${id}`);
    }
    const op = textOf(field(need, 'op'));
    try {
      const selector = has(need, 'selector')
        ? decode(this.#host.codec, field(need, 'selector'))
        : null;
      const result =
        op === 'count'
          ? elements.count(object)
          : op === 'at' && selector?.kind === 'number'
            ? elements.at(object, Number(selector.asDecimal()!.toString()))
            : op === 'find' && selector?.kind === 'text'
              ? elements.find(object, selector.asText()!)
              : undefined;
      if (result === undefined) {
        return propertyFailure(details, `Malformed collection need ${op}`);
      }
      return { value: encode(this.#host.codec, result) };
    } catch (error) {
      if (error instanceof ScriptError) {
        return { fail: this.#failure(error) };
      }
      return propertyFailure(details, hostDetail(error));
    }
  }

  #effect(need: Json): Record<string, Frame> {
    const script = textOf(field(need, 'script'))!;
    const name = textOf(field(need, 'grant'))!;
    const phase = textOf(
      field(need, 'phase'),
    ) as keyof SegmentLifecycle<unknown>;
    const grant = this.#host.grantOf(script, name);
    const named = textOf(field(need, 'coordinator'));
    const hooks =
      (named ? this.#host.session.coordinator(named) : undefined) ??
      grant?.coordinator ??
      grant?.capability.lifecycle;
    const segment = textOf(field(need, 'segment'))!;
    const result: EffectResult =
      !grant || !hooks
        ? { status: 'unknown', detail: `No lifecycle hooks for ${name}` }
        : runEffectHook(() =>
            hooks[phase]({
              group: this.#host.group,
              scriptName: script,
              runId: textOf(field(need, 'run'))!,
              grantName: name,
              segmentId: segment,
              binding: grant.binding,
              now: parseInstant(textOf(field(need, 'now'))!),
              grants: textsOf(field(need, 'grants')).map(g => ({
                grantName: g,
                binding: this.#host.grantOf(script, g)?.binding,
              })),
            }),
          );
    if (result.status !== 'ok' && result.detail !== undefined) {
      this.#effectDetails.set(`${segment}/${phase}`, result.detail);
    }
    return { status: result.status };
  }

  #release(need: Json) {
    const script = textOf(field(need, 'script'))!;
    const name = textOf(field(need, 'grant'))!;
    const grant = this.#host.grantOf(script, name);
    try {
      grant?.capability.release?.({
        group: this.#host.group,
        scriptName: script,
        grantName: name,
        binding: grant.binding,
        now: parseInstant(textOf(field(need, 'now'))!),
        reason: textOf(field(need, 'reason')) as ReleaseReason,
      });
    } catch {
      // Exceptions cannot refuse release.
    }
  }

  // ---------------------------------------------------------------------
  // Reports and the futures they settle
  // ---------------------------------------------------------------------

  #report(j: Json): Report & { climbed?: boolean } {
    const r = plain(j) as Record<string, unknown> & { kind: string };
    const value = (name: string) => decode(this.#host.codec, field(j, name));
    switch (r.kind) {
      case 'run end': {
        if (has(j, 'result')) {
          r.result = value('result');
        }
        if (has(j, 'error')) {
          const error = value('error');
          errorMaps.set(r, error);
          r.error = scriptError(error);
        }
        const effect = r.effect as EffectFailure | undefined;
        if (effect) {
          const detail = this.#effectDetails.get(
            `${effect.segment}/${effect.phase}`,
          );
          if (detail !== undefined) {
            effect.detail = detail;
          }
        }
        break;
      }
      case 'effect failure': {
        const detail = this.#effectDetails.get(
          `${String(r.segment)}/${String(r.phase)}`,
        );
        if (detail !== undefined) {
          r.detail = detail;
        }
        break;
      }
      case 'unhandled': {
        if (!r.delivery) {
          delete r.delivery;
        }
        const message = field(j, 'message');
        r.message = {
          name: textOf(field(message, 'name')),
          args: listOf(field(message, 'args')).map(a =>
            decode(this.#host.codec, a),
          ),
        };
        if (has(j, 'target')) {
          r.target = value('target').asObject();
        }
        break;
      }
      case 'run started':
        r.args = listOf(field(j, 'args')).map(a => decode(this.#host.codec, a));
        if (has(j, 'fn')) {
          r.fn = value('fn');
        }
        break;
      case 'decided':
        r.vetoes = listOf(field(j, 'vetoes')).map(v => ({
          script: textOf(field(v, 'script')),
          run: textOf(field(v, 'run')),
          reason: decode(this.#host.codec, field(v, 'reason')),
        }));
        r.undecided = (r.undecided as { run: string }[]).map(u =>
          u.run ? u : (({ run: _, ...rest }) => rest)(u),
        );
        break;
      case 'call failed': {
        const operation = r.operation as { capability: string };
        operation.capability =
          this.#host.session.capabilityName(operation.capability) ??
          operation.capability;
        const call = String(r.call);
        const detail = call
          ? this.#failureDetails.get(call)
          : this.#propertyDetails.shift();
        r.detail =
          detail ??
          ((r.detail as string) || 'Host result rejected by the Core');
        break;
      }
      case 'host error':
        r.code = r.code as HostErrorCode;
        break;
    }
    return r as unknown as Report & { climbed?: boolean };
  }

  /** The reports of a final reply, with the futures they settle. */
  reports(ok: Json): Report[] {
    const rows = listOf(field(ok, 'reports')).map(j => this.#report(j));
    for (const id of textsOf(field(ok, 'gone'))) {
      this.#settle(id, undefined, sendFailed('function gone'));
    }
    const unhandled = new Set(
      rows.flatMap(r =>
        r.kind === 'unhandled' && r.delivery ? [r.delivery] : [],
      ),
    );
    for (const r of rows) {
      switch (r.kind) {
        case 'charge result':
          this.#charges.get(r.request)?.(r);
          this.#charges.delete(r.request);
          break;
        case 'run started':
          if (r.delivery) {
            this.#runs.set(r.run, r.delivery);
          }
          break;
        case 'run end': {
          if (r.run) {
            this.#runs.delete(r.run);
          }
          // Its message went on up the Message Path: the asker still waits.
          if (r.climbed || !r.delivery) {
            break;
          }
          if (unhandled.has(r.delivery)) {
            this.#settle(r.delivery, undefined, sendFailed('unhandled'));
          } else if (r.outcome === 'completed') {
            this.#settle(r.delivery, r.result ?? nothing);
          } else {
            this.#settle(
              r.delivery,
              undefined,
              sendFailed(
                r.outcome,
                r.outcome === 'errored' ? errorMaps.get(r) : null,
              ),
            );
          }
          break;
        }
        case 'run discarded':
          if (r.reason !== 'rewind') {
            const delivery = this.#runs.get(r.run);
            if (delivery) {
              this.#settle(delivery, undefined, sendFailed('stopped'));
            }
          }
          this.#runs.delete(r.run);
          break;
        case 'unhandled':
          if (r.delivery) {
            this.#settle(r.delivery, undefined, sendFailed('unhandled'));
          }
          break;
        case 'stop':
          for (const id of r.droppedMessages) {
            this.#settle(id, undefined, sendFailed('stopped'));
          }
          for (const run of r.discardedRuns) {
            const delivery = this.#runs.get(run);
            if (delivery) {
              this.#settle(delivery, undefined, sendFailed('stopped'));
            }
            this.#runs.delete(run);
          }
          break;
        // A Delivery, Request or Decision whose Target was retired before
        // it drained (Target Retirement).
        case 'host error': {
          if (!r.delivery) {
            break;
          }
          const error = new HostError(r.code, r.detail ?? r.code);
          const waiting = this.#requests.get(r.delivery);
          this.#requests.delete(r.delivery);
          waiting?.reject(error);
          const d = this.#decisions.get(r.delivery);
          if (d) {
            this.#decisions.delete(r.delivery);
            d.sealed = true;
            d.reject(error);
          }
          break;
        }
        case 'decided': {
          const id = r.broadcast ?? r.delivery!;
          const d = this.#decisions.get(id);
          if (d) {
            this.#decisions.delete(id);
            d.sealed = true;
            const { kind: _, ...decided } = r;
            d.resolve(decided);
          }
          break;
        }
      }
      delete (r as { climbed?: boolean }).climbed;
    }
    this.#failureDetails.clear();
    this.#effectDetails.clear();
    this.#propertyDetails = [];
    return rows;
  }

  #settle(delivery: string, value?: Value, failure?: ScriptError) {
    const waiting = this.#requests.get(delivery);
    if (!waiting) {
      return;
    }
    this.#requests.delete(delivery);
    if (failure) {
      waiting.reject(failure);
    } else {
      waiting.resolve(value!);
    }
  }

  // ---------------------------------------------------------------------
  // Queued calls, Pumps and combined admission
  // ---------------------------------------------------------------------

  /** Message data shared with the Script combined operation. */
  messageFrame(m: Message, call: string): Frame {
    requireArgs(m.args ?? [], `${call}('${m.name}')`, m.name);
    return {
      name: m.name,
      args: encodeAll(this.#host.codec, m.args ?? []),
      limits: m.limits ? { ...m.limits } : undefined,
    };
  }

  queue(
    m: string,
    fields: Record<string, Frame | undefined>,
    message?: Message,
  ): string {
    const ok = this.send(m, {
      ...fields,
      ...(message ? { message: this.messageFrame(message, m) } : {}),
    });
    this.ready();
    return textOf(field(ok, 'delivery')) ?? textOf(field(ok, 'broadcast'))!;
  }

  #cancellable(
    id: string,
    signal: AbortSignal | undefined,
    live: () => boolean,
  ) {
    if (!signal) {
      return;
    }
    const cancel = () => {
      if (live()) {
        this.control('cancel-delivery', { delivery: id });
      }
    };
    if (signal.aborted) {
      cancel();
    } else {
      signal.addEventListener('abort', cancel, { once: true });
    }
  }

  waiting(id: string, signal?: AbortSignal): Requested {
    let waiting!: Waiting;
    const result = new Promise<Value>((resolve, reject) => {
      waiting = { resolve, reject };
    });
    // The Host may never read a failed result.
    result.catch(() => {});
    this.#requests.set(id, waiting);
    this.#cancellable(id, signal, () => this.#requests.has(id));
    return { id, result };
  }

  ask(
    to: Record<string, Frame>,
    m: Message,
    o?: CancellationOptions,
  ): Requested {
    return this.waiting(this.queue('request', to, m), o?.signal);
  }

  decision(
    fields: Record<string, Frame>,
    m: Message,
    o?: CancellationOptions,
  ): Deciding {
    const id = this.queue('decide', fields, m);
    let deciding!: Deciding_;
    const decided = new Promise<Decided>((resolve, reject) => {
      deciding = { reject, resolve, sealed: false };
    });
    decided.catch(() => {});
    this.#decisions.set(id, deciding);
    // A sealed Verdict ignores its deadline.
    this.#cancellable(id, o?.signal, () => !deciding.sealed);
    return { id, decided };
  }

  /** Reload and Library replacement end Runs and settle their futures. */
  lifecycle(m: string, fields: Record<string, Frame | undefined>): Report[] {
    const reports = this.reports(this.worker(m, fields) ?? null);
    this.ready();
    return reports;
  }

  /** Shared by Script and Object targets. No fallback on old guests. */
  combined(
    m: string,
    fields: () => Record<string, Frame | undefined>,
    now: bigint,
    o?: PumpOptions & CancellationOptions,
  ): PumpedRequest {
    if (this.#combining) {
      return { admitted: false, error: new HostError('reentrant call') };
    }
    if (!this.#host.session.requestPump) {
      return {
        admitted: false,
        error: new HostError(
          'invalid value',
          'talk.wasm lacks request-pump-fields-v1',
        ),
      };
    }
    this.#combining = true;
    let requested: Requested | undefined;
    let waiting!: Waiting;
    const result = new Promise<Value>((resolve, reject) => {
      waiting = { resolve, reject };
    });
    result.catch(() => {});
    let sent = false;
    let refused = false;
    let cancelled = o?.signal?.aborted ?? false;
    let token: Raw;
    const cancel = () => {
      if (!sent) {
        cancelled = true;
        return;
      }
      if (refused) {
        return;
      }
      if (requested) {
        if (this.#requests.has(requested.id)) {
          this.control('cancel-delivery', { delivery: requested.id });
        }
      } else {
        this.control('cancel-correlated', { token });
      }
    };
    o?.signal?.addEventListener('abort', cancel, { once: true });
    try {
      this.#host.session.syncKinds();
      if (o?.signal?.aborted) {
        // In a synchronous reactor an already-aborted signal must land before
        // execution, rather than waiting for the first guest callback. This
        // still admits once and Pumps once, on a negotiated guest only.
        const ok = this.send(
          m === 'request-pump' ? 'request' : 'call',
          fields(),
        );
        const id = textOf(field(ok, 'delivery'))!;
        requested = this.waiting(id, o.signal);
        const pumped = this.send('pump', {
          now: formatInstant(now),
          fuelSlice: o.fuelSlice,
          fuelCap: o.fuelCap,
        });
        return {
          admitted: true,
          requested,
          pump: { ok: true, result: this.pumpResult(pumped) },
        };
      }
      token = this.#host.session.nextToken();
      const ok = this.send(
        m,
        {
          ...fields(),
          token,
          now: formatInstant(now),
          fuelSlice: o?.fuelSlice,
          fuelCap: o?.fuelCap,
        },
        packet => {
          sent = true;
          const id = textOf(field(packet, 'delivery'));
          if (id) {
            const replyToken = field(packet, 'token');
            if (
              !replyToken ||
              typeof replyToken !== 'object' ||
              Array.isArray(replyToken) ||
              replyToken.kind !== 'number' ||
              replyToken.source !== token.json
            ) {
              throw new HostError(
                'invalid value',
                'The reply names another correlation token',
              );
            }
            requested = { id, result };
            this.#requests.set(id, waiting);
          } else if (field(packet, 'need') === undefined) {
            refused = true;
          }
          if (cancelled && !refused) {
            cancelled = false;
            cancel();
          }
        },
      );
      if (!requested) {
        throw new HostError(
          'invalid value',
          'The combined reply omitted its delivery',
        );
      }
      return {
        admitted: true,
        requested,
        pump: { ok: true, result: this.pumpResult(ok) },
      };
    } catch (error) {
      if (!requested) {
        return { admitted: false, error };
      }
      this.ready();
      return { admitted: true, requested, pump: { ok: false, error } };
    } finally {
      this.#combining = false;
      if (!requested) {
        o?.signal?.removeEventListener('abort', cancel);
      } else {
        requested.result.then(
          () => o?.signal?.removeEventListener('abort', cancel),
          () => o?.signal?.removeEventListener('abort', cancel),
        );
      }
    }
  }

  cancelCausalWork(ids: readonly string[]) {
    const ok = this.worker('cancel-causal-work', { ids: [...ids] });
    const reports = this.reports(ok);
    const raw = textOf(field(ok, 'nextDeadline'));
    const nextDeadline = raw ? parseInstant(raw) : undefined;
    refreshDeadline(this.#host.group, nextDeadline);
    if (boolOf(field(ok, 'ready'))) {
      queueMicrotask(() => this.ready());
    }
    return { reports, ...(nextDeadline === undefined ? {} : { nextDeadline }) };
  }

  pump(now: bigint, o?: PumpOptions): PumpResult {
    const ok = this.worker('pump', {
      now: formatInstant(now),
      fuelSlice: o?.fuelSlice,
      fuelCap: o?.fuelCap,
    });
    return this.pumpResult(ok);
  }

  pumpResult(ok: Json): PumpResult {
    this.#restored.clear();
    const deadline = textOf(field(ok, 'nextDeadline'));
    return {
      state: textOf(field(ok, 'state')) as PumpResult['state'],
      ...(deadline ? { nextDeadline: parseInstant(deadline) } : {}),
      fuelUsed: intOf(field(ok, 'fuelUsed')) ?? 0,
      reports: this.reports(ok),
    };
  }

  recordRestored(id: string, pending: Json): void {
    this.#restored.set(id, pending);
  }

  settle(callId: string, s: Settlement): Call<unknown> | undefined {
    const pending = this.#restored.get(callId);
    const adopt = 'adopt' in s;
    if (adopt && pending) {
      const grant = this.#host.grantOf(
        textOf(field(pending, 'script'))!,
        textOf(field(pending, 'grant'))!,
      );
      const op = grant?.capability.operations.get(
        textOf(field(pending, 'operation'))!,
      );
      if (op?.mode === 'suspending' && op.run) {
        throw new HostError('not adoptable', `${callId} runs a Promise`);
      }
    }
    this.send('settle', {
      call: callId,
      settlement:
        'answer' in s
          ? { answer: encode(this.#host.codec, s.answer) }
          : 'fail' in s
            ? { fail: this.#failure(s.fail) }
            : 'reissue' in s
              ? { reissue: true }
              : { adopt: true },
    });
    this.#restored.delete(callId);
    this.ready();
    if (!adopt || !pending) {
      return undefined;
    }
    const grant = this.#host.grantOf(
      textOf(field(pending, 'script'))!,
      textOf(field(pending, 'grant'))!,
    )!;
    const live: Pending = { abort: new AbortController(), live: true };
    this.#calls.set(callId, live);
    return this.#callOf(pending, grant, live, () => {
      throw new HostError('invalid value', 'Charge only while starting');
    });
  }
}
