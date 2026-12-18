// One guest instance and its Message Layer conversation: refs, the
// negotiated features, and the declarations mirrored into it. Each Group has
// its own guest, as the Go adapter does, so a callback in one Group never
// holds up another, and a guest that traps loses only its Group.
import type { CapabilityDef, Grant, SegmentCoordinator } from '../capabilities';
import {
  HostError,
  LoadError,
  MailboxFull,
  type HostErrorCode,
  type LoadDiagnostic,
} from '../errors';
import { operationData, shapeData } from '../manifest';
import type { ObjectKind } from '../objects';
import type { BinaryValueOptions } from '../binary-value';
import {
  decodeBinaryFrame,
  decodeNeed,
  encodeBinaryFrame,
  encodeResult,
  isBinaryNeed,
  isRequestPumpBinary,
  placeholderValues,
  requestPumpFeature,
  callbacksFeature,
} from '../request-pump-binary';
import { standardChecks } from '../standard-capability-checks';
import { isMusicalClock } from '../standard-capabilities';
import type { Versions } from '../versions';
import { guestPayload } from './codec';
import {
  InstanceLostError,
  Reactor,
  type Diagnostics,
  type FrameTransport,
} from './reactor';
import {
  Raw,
  answerFields,
  field,
  frameJSON,
  frameTree,
  intOf,
  plain,
  readReply,
  textOf,
  textsOf,
  type Frame,
  type Json,
} from './wire';

/** The features this Host relies on; a guest without one is refused. */
export const features = [
  'paused-inputs-v1',
  'abandoned-before-needs-v1',
  'crossing-trace-v1',
  'climb-v1',
  'function-gone-v1',
  'standard-refinements-v1',
  'restore-bindings-v1',
] as const;

const drainsFeature = 'broadcast-drained-v1';

/** Features this Host uses when the guest offers them (#1143). */
export const optionalFeatures = [
  'live-runs-v1',
  'target-holds-v1',
  'cancel-causal-work-v1',
  drainsFeature,
  'target-retirement-v1',
  'object-elements-v1',
  requestPumpFeature,
  callbacksFeature,
] as const;

/** Answers one interim need with its `…-result` fields. */
export type NeedHandler = (need: Json, packet: Json) => Record<string, Frame>;
/** Sees every reply of an exchange, interim ones included. */
export type Observer = (packet: Json, m: string) => void;

/** The Core's names for its definitions, shared by every guest it makes. */
export type Registry = {
  handleOf(def: CapabilityDef<unknown>): string;
  readonly kinds: readonly ObjectKind[];
};

// Methods whose first frame goes binary once Request/Pump binary is negotiated.
const binaryMethods = new Set([
  'request',
  'call',
  'pump',
  'request-pump',
  'call-pump',
]);
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const unsupportedFeature = new Error(
  'Message Layer protocol error: unsupported feature',
);

const failure = (err: Json): Error => {
  const kind = textOf(field(err, 'kind'));
  if (
    kind === 'protocol error' &&
    textOf(field(err, 'detail')) === 'unsupported feature'
  ) {
    return unsupportedFeature;
  }
  if (kind === 'host error') {
    return new HostError(
      textOf(field(err, 'code')) as HostErrorCode,
      textOf(field(err, 'detail')) || textOf(field(err, 'code')),
    );
  }
  if (kind === 'load error') {
    return new LoadError(plain(field(err, 'diagnostics')) as LoadDiagnostic[]);
  }
  if (kind === 'mailbox full') {
    return new MailboxFull('mailbox full');
  }
  return new Error(
    `Message Layer ${kind ?? 'error'}: ${textOf(field(err, 'detail')) ?? ''}`,
  );
};

// Validate before the observer sees settlements or a combined admission.
// The two prefixes let one reply-local set cover both kinds of id.
const checkDrains = (ok: Json | undefined) => {
  const rows = field(ok, 'reports');
  if (!Array.isArray(rows)) {
    return;
  }
  let seen: Set<string> | undefined;
  const add = (id: Json | undefined, pattern: RegExp) => {
    if (typeof id !== 'string' || !pattern.test(id) || seen?.has(id)) {
      throw new InstanceLostError('Invalid or repeated Broadcast drain id');
    }
    (seen ??= new Set()).add(id);
  };
  for (const row of rows) {
    if (field(row, 'kind') !== 'broadcast drained') {
      continue;
    }
    add(field(row, 'broadcast'), /^b[1-9]\d*$/);
    const recipients = field(row, 'recipients');
    if (!Array.isArray(recipients)) {
      throw new InstanceLostError('Missing Broadcast recipient list');
    }
    for (const id of recipients) {
      add(id, /^d[1-9]\d*$/);
    }
  }
};

const costFrame = (c: { alloc?: number; fuel: number }) => ({
  fuel: c.fuel,
  alloc: c.alloc ?? 0,
});

const isStandard = (def: CapabilityDef<unknown>) =>
  [...def.operations.values()].some(op => standardChecks(op));
const segmentBound = (def: CapabilityDef<unknown>) =>
  [...def.operations.values()].some(
    op => op.mode !== 'suspending' && op.segmentBound,
  );

const isFrameTransport = (
  value: FrameTransport | WebAssembly.Module,
): value is FrameTransport =>
  typeof (value as FrameTransport).frameBytes === 'function';

export class Session {
  readonly transport: FrameTransport;
  readonly versions: Versions;
  private readonly registry: Registry;
  #ref = 0;
  #lost?: InstanceLostError;
  readonly #definitions = new Map<CapabilityDef<unknown>, string>();
  readonly #grants = new Map<Grant<unknown>, number>();
  readonly #coordinators = new Map<SegmentCoordinator, string>();
  readonly #kinds = new Set<string>();
  readonly #libraries = new Set<string>();
  readonly liveRuns: boolean;
  readonly causalWork: boolean;
  readonly targetHolds: boolean;
  readonly targetRetirement: boolean;
  /** Whether the guest accepts Object Collection declarations. */
  readonly elements: boolean;
  readonly requestPump: boolean;
  readonly callbacks: boolean;
  #token = 0n;
  /** How Values in binary frames resolve, once a Group binds its own. */
  #values: BinaryValueOptions = placeholderValues({
    encodeFunction: guestPayload,
  });

  nextToken(): Raw {
    if (this.#token === 2n ** 64n - 1n) {
      throw new HostError('invalid value', 'Correlation tokens exhausted');
    }
    return new Raw((++this.#token).toString());
  }

  constructor(
    transport: FrameTransport,
    registry: Registry,
    binaryCallbacks?: boolean,
  );
  constructor(
    module: WebAssembly.Module,
    diagnostics: Diagnostics,
    registry: Registry,
    binaryCallbacks?: boolean,
  );
  constructor(
    source: FrameTransport | WebAssembly.Module,
    diagnosticsOrRegistry: Diagnostics | Registry,
    registryOrBinaryCallbacks?: Registry | boolean,
    binaryCallbacks = true,
  ) {
    let binary: boolean;
    if (isFrameTransport(source)) {
      this.transport = source;
      this.registry = diagnosticsOrRegistry as Registry;
      binary =
        typeof registryOrBinaryCallbacks === 'boolean'
          ? registryOrBinaryCallbacks
          : true;
    } else {
      this.transport = new Reactor(
        source,
        diagnosticsOrRegistry as Diagnostics,
      );
      this.registry = registryOrBinaryCallbacks as Registry;
      binary = binaryCallbacks;
    }
    let requested: string[] = [
      ...features,
      ...optionalFeatures.filter(f => binary || f !== callbacksFeature),
    ];
    // A refused hello changes nothing. Probe the guest before retrying so
    // missing optional features never disable unrelated ones.
    let hello: Json;
    try {
      hello = this.exchange('hello', { protocol: 1, features: requested });
    } catch (error) {
      if (error !== unsupportedFeature) {
        throw error;
      }
      const probe = this.exchange('hello', { protocol: 1 });
      const available = new Set(textsOf(field(probe, 'features')));
      requested = requested.filter(f => available.has(f));
      hello = this.exchange('hello', { protocol: 1, features: requested });
    }
    const offered = new Set(textsOf(field(hello, 'features')));
    const negotiated = (f: string) => requested.includes(f) && offered.has(f);
    this.liveRuns = negotiated('live-runs-v1');
    this.causalWork = negotiated('cancel-causal-work-v1');
    this.targetHolds = negotiated('target-holds-v1');
    this.targetRetirement = negotiated('target-retirement-v1');
    this.elements = negotiated('object-elements-v1');
    this.requestPump = negotiated(requestPumpFeature);
    this.callbacks = negotiated(callbacksFeature);
    // A legacy reactor can refuse the initial hello. A successful opt-in
    // must acknowledge the feature, including after a probe.
    const missing: string[] = features.filter(f => !negotiated(f));
    if (requested.includes(drainsFeature) && !negotiated(drainsFeature)) {
      missing.push(drainsFeature);
    }
    if (missing.length) {
      throw new InstanceLostError(`talk.wasm lacks ${missing.join(', ')}`);
    }
    this.versions = {
      language: textOf(field(hello, 'language'))!,
      costModel: textOf(field(hello, 'costModel'))!,
      unicode: textOf(field(hello, 'unicode'))!,
      core: textOf(field(hello, 'core'))!,
      saveFormat: textOf(field(hello, 'saveFormat'))!,
    };
  }

  /**
   * One complete exchange: the message, then every need answered under its
   * ref, until the final reply. Returns its `ok`, or throws its `err`.
   * A callback may start other exchanges meanwhile, under their own refs.
   */
  exchange(
    m: string,
    fields: Record<string, Frame | undefined>,
    answer?: NeedHandler,
    observe?: Observer,
  ): Json {
    if (this.#lost) {
      throw this.#lost;
    }
    const ref = ++this.#ref;
    const binaryExchange = this.requestPump && binaryMethods.has(m);
    const first = { m, ref, ...fields };
    let input = binaryExchange
      ? new Uint8Array(encodeBinaryFrame(frameTree(first), this.#values))
      : encoder.encode(frameJSON(first));
    for (;;) {
      const output = this.transport.frameBytes(input);
      const bytes = new Uint8Array(output);
      const binaryReply = isRequestPumpBinary(bytes);
      let packet: Json;
      try {
        packet = binaryReply
          ? this.#readBinary(output, binaryExchange)
          : readReply(decoder.decode(output));
        checkDrains(field(packet, 'ok'));
      } catch (error) {
        this.#lost =
          error instanceof InstanceLostError
            ? error
            : new InstanceLostError(`Invalid reply to ${m}: ${String(error)}`);
        throw this.#lost;
      }
      const need = field(packet, 'need');
      if (intOf(field(packet, 'ref')) !== ref) {
        throw new InstanceLostError(`The reply to ${m} has another ref`);
      }
      observe?.(packet, m);
      const err = field(packet, 'err');
      if (err !== undefined) {
        throw failure(err);
      }
      if (binaryExchange && !binaryReply && need === undefined) {
        throw new InstanceLostError(
          'The binary exchange ended with a JSON success',
        );
      }
      if (need === undefined) {
        return field(packet, 'ok') ?? null;
      }
      if (!answer) {
        throw new InstanceLostError(`${m} asked for an unexpected need`);
      }
      const name = textOf(field(need, 'm'))!;
      const result = answer(need, packet);
      const binary = this.callbacks
        ? encodeResult(
            name,
            ref,
            fields.group as string | undefined,
            answerFields(result),
            this.#values,
          )
        : undefined;
      input = binary
        ? new Uint8Array(binary)
        : encoder.encode(
            frameJSON({
              ...result,
              m: `${name}-result`,
              ref,
              group: fields.group,
            }),
          );
    }
  }

  // A binary reply is checked against what was negotiated by its tag alone.
  #readBinary(output: ArrayBuffer, binaryExchange: boolean): Json {
    const need = isBinaryNeed(new Uint8Array(output));
    if (need ? !this.callbacks : !binaryExchange) {
      throw new InstanceLostError('Unnegotiated binary reply');
    }
    return need ? decodeNeed(output, this.#values) : decodeBinaryFrame(output);
  }

  /** Resolves binary callback Values as the Group that owns this guest does. */
  bind(values: BinaryValueOptions): void {
    this.#values = values;
  }

  /** The guest's handle for a Capability, declared on first use. */
  define(def: CapabilityDef<unknown>): string {
    let handle = this.#definitions.get(def);
    if (handle !== undefined) {
      return handle;
    }
    handle = this.registry.handleOf(def);
    this.exchange('define-capability', {
      name: def.name,
      handle,
      ops: [...def.operations].map(([name, op]) => ({
        ...operationData(name, op),
        description: op.description,
        examples: op.examples ? [...op.examples] : undefined,
      })) as Frame,
      segmentLifecycle: segmentBound(def) || undefined,
      release: def.release ? true : undefined,
      // The guest makes its own musical clock declaration (chapter 9).
      standard: isStandard(def) && !isMusicalClock(def) ? def.name : undefined,
      musicalClock: isMusicalClock(def) || undefined,
    });
    this.#definitions.set(def, handle);
    return handle;
  }

  /** The guest's handle for a Grant, made on first use. */
  grant(grant: Grant<unknown>): number {
    let handle = this.#grants.get(grant);
    if (handle !== undefined) {
      return handle;
    }
    const def = grant.capability;
    const capability = this.define(def);
    let coordinator: string | undefined;
    if (segmentBound(def) && grant.coordinator) {
      coordinator = this.#coordinators.get(grant.coordinator);
      if (coordinator === undefined) {
        coordinator = `coordinator-${this.#coordinators.size + 1}`;
        this.#coordinators.set(grant.coordinator, coordinator);
      }
    }
    const standard = isStandard(def);
    const binding = grant.binding as { maxRows?: number } | string | undefined;
    const ok = this.exchange('grant', {
      capability,
      ops: [...grant.ops].sort(),
      coordinator,
      locale:
        standard && def.name === 'locale'
          ? typeof binding === 'string'
            ? binding
            : 'und'
          : undefined,
      maxRows:
        standard && def.name === 'sqlite' && typeof binding === 'object'
          ? binding.maxRows
          : undefined,
    });
    handle = intOf(field(ok, 'grant'))!;
    this.#grants.set(grant, handle);
    return handle;
  }

  /** A declared Capability's name, from the handle the guest reports. */
  capabilityName(handle: string): string | undefined {
    for (const [def, h] of this.#definitions) {
      if (h === handle) {
        return def.name;
      }
    }
    return undefined;
  }

  /** The coordinator a Grant's effect need names, by the name given it here. */
  coordinator(name: string): SegmentCoordinator | undefined {
    for (const [c, n] of this.#coordinators) {
      if (n === name) {
        return c;
      }
    }
    return undefined;
  }

  /** Declares every Object Kind the Core knows that this guest doesn't yet. */
  syncKinds(): void {
    for (const kind of this.registry.kinds) {
      if (this.#kinds.has(kind.name)) {
        continue;
      }
      if (kind.elements && !this.elements) {
        throw new HostError(
          'invalid value',
          `talk.wasm lacks object-elements-v1 for ${kind.name}'s collection`,
        );
      }
      this.exchange('define-object-kind', {
        name: kind.name,
        ...(kind.elements
          ? {
              elements: {
                shape: shapeData(kind.elements.shape) as Frame,
                countCost: costFrame(kind.elements.countCost),
                atCost: costFrame(kind.elements.atCost),
                findCost: costFrame(kind.elements.findCost),
              },
            }
          : {}),
        props: [...kind.props].map(([name, p]) => ({
          name,
          shape: (p.shape ? shapeData(p.shape) : 'value') as Frame,
          readOnly: !p.set,
          getCost: { fuel: p.getCost?.fuel ?? 0, alloc: p.getCost?.alloc ?? 0 },
          setCost: { fuel: p.setCost?.fuel ?? 0, alloc: p.setCost?.alloc ?? 0 },
        })),
        parentKinds: [...kind.parentKinds],
      });
      this.#kinds.add(kind.name);
    }
  }

  /** Whether this guest has compiled a Library, by its identity. */
  hasLibrary(identity: string): boolean {
    return this.#libraries.has(identity);
  }
  addedLibrary(identity: string): void {
    this.#libraries.add(identity);
  }
}
