// Fast, talk.wasm-free tests for the FrameTransport seam, Session protocol
// refusals, and WasmExchange settlement/cancellation state machine (#2402).
import { describe, expect, test } from 'bun:test';
import {
  defineCapability,
  shape,
  type EffectResult,
  type Grant,
} from '../src/capabilities';
import type { Group } from '../src/embedding';
import { defineObjectKind } from '../src/objects';
import { HostError, ScriptError } from '../src/errors';
import {
  decodeBinaryFrame,
  encodeBinaryFrame,
  isRequestPumpBinary,
  requestPumpFeature,
} from '../src/request-pump-binary';
import { map, num, text, type Value } from '../src/values';
import { WasmExchange } from '../src/wasm/exchange';
import { WasmGroup, type GroupCore } from '../src/wasm/group';
import { InstanceLostError, type FrameTransport } from '../src/wasm/reactor';
import {
  Session,
  features as requiredFeatures,
  type Registry,
} from '../src/wasm/session';
import {
  field,
  frameJSON,
  frameTree,
  intOf,
  plain,
  readReply,
  textOf,
  type Frame,
  type Json,
} from '../src/wasm/wire';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

const jsonBytes = (frame: Frame): ArrayBuffer => {
  const encoded = encoder.encode(frameJSON(frame));
  return encoded.buffer.slice(
    encoded.byteOffset,
    encoded.byteOffset + encoded.byteLength,
  );
};

const binaryBytes = (frame: Frame): ArrayBuffer =>
  encodeBinaryFrame(frameTree(frame));

const defaultHello = (
  extraFeatures: readonly string[] = [],
  omitted: readonly string[] = [],
): Frame => ({
  protocol: 1,
  features: [...requiredFeatures, ...extraFeatures].filter(
    f => !omitted.includes(f),
  ),
  language: '0.1',
  costModel: '0.1',
  unicode: '18.0.0',
  core: 'scripted/test',
  saveFormat: '1',
});

type DecodedRequest = {
  binary: boolean;
  frame: Json;
  m: string;
  ref: number;
};

type ScriptHandler = (req: DecodedRequest) => Frame | ArrayBuffer;

const isArrayBuffer = (value: Frame | ArrayBuffer): value is ArrayBuffer =>
  value !== null && typeof value === 'object' && 'byteLength' in value;

/** Scripted in-process FrameTransport for talk.wasm-free Session & WasmExchange tests. */
const scriptedTransport = (
  handler: ScriptHandler,
  o?: {
    hello?: Frame;
    helloFeatures?: readonly string[];
    memoryBytes?: number;
  },
): {
  sent: DecodedRequest[];
  transport: FrameTransport;
} => {
  const sent: DecodedRequest[] = [];
  const transport: FrameTransport = {
    frameBytes(bytes: Uint8Array): ArrayBuffer {
      const binary = isRequestPumpBinary(bytes);
      const buffer = bytes.slice().buffer;
      const frame = binary
        ? decodeBinaryFrame(buffer)
        : readReply(decoder.decode(bytes));
      const req: DecodedRequest = {
        binary,
        frame,
        m: textOf(field(frame, 'm'))!,
        ref: intOf(field(frame, 'ref'))!,
      };
      sent.push(req);
      if (req.m === 'hello') {
        return jsonBytes({
          ref: req.ref,
          ok: o?.hello ?? defaultHello(o?.helloFeatures),
        });
      }
      const reply = handler(req);
      return isArrayBuffer(reply) ? reply : jsonBytes(reply);
    },
    memoryBytes: () => o?.memoryBytes ?? 65_536,
  };
  return { sent, transport };
};

const emptyRegistry: Registry = {
  handleOf: def => def.name,
  kinds: [],
};

const makeExchange = (
  handler: ScriptHandler,
  o?: {
    binaryCallbacks?: boolean;
    grants?: Record<string, Record<string, Grant<unknown>>>;
    helloFeatures?: readonly string[];
    onReady?: () => void;
    trace?: (line: string) => void;
  },
) => {
  const { sent, transport } = scriptedTransport(handler, {
    helloFeatures: o?.helloFeatures,
  });
  const session = new Session(
    transport,
    emptyRegistry,
    o?.binaryCallbacks ?? false,
  );
  const group = {} as Group;
  const exchange = new WasmExchange({
    group,
    name: 'g',
    session,
    codec: {
      identity: group,
      object: () => undefined,
    },
    trace: o?.trace,
    onReady: o?.onReady,
    grantOf: (script, name) => o?.grants?.[script]?.[name],
    resolve: () => ({ grants: [], objects: [] }),
  });
  return { exchange, sent, session, transport };
};

const binaryPumpOk = (ref: number, extra: Record<string, Frame> = {}) =>
  binaryBytes({
    ref,
    ...extra,
    ok: {
      state: 'idle',
      fuelUsed: 0,
      reports: [],
    },
  });

const settleError = async (promise: Promise<Value>): Promise<ScriptError> => {
  try {
    await promise;
    throw new Error('expected rejection');
  } catch (error) {
    return error as ScriptError;
  }
};

// A guest refuses a hello naming a feature it doesn't know, so the session
// probes for support and requests just the features the guest offers.
const olderGuest = (unknown: string[], offered: string[]) => {
  const requests: string[] = [];
  const transport: FrameTransport = {
    memoryBytes: () => 0,
    frameBytes(bytes) {
      const request = decoder.decode(bytes);
      requests.push(request);
      const ref = requests.length;
      if (
        request.includes('"hello"') &&
        unknown.some(f => request.includes(f))
      ) {
        return jsonBytes({
          ref,
          err: { kind: 'protocol error', detail: 'unsupported feature' },
        });
      }
      return jsonBytes({
        ref,
        // The probe omits unknown features. Let the final reply advertise
        // them to check that an unrequested feature stays disabled.
        ok: request.includes('"hello"')
          ? defaultHello(offered, ref === 2 ? unknown : [])
          : {},
      });
    },
  };
  const session = new Session(transport, emptyRegistry, false);
  const group = new WasmGroup(
    {
      session: () => session,
      install: () => {},
      recompile: lib => lib,
      kind: () => undefined,
    },
    { name: 'demo' },
  );
  return { requests, session, group };
};

describe('Session FrameTransport seam and protocol refusals', () => {
  test('constructs over a scripted FrameTransport and exposes memoryBytes via WasmGroup', () => {
    const { sent, transport } = scriptedTransport(
      req => ({ ref: req.ref, ok: {} }),
      { memoryBytes: 131_072 },
    );
    const session = new Session(transport, emptyRegistry, false);
    expect(session.versions.core).toBe('scripted/test');
    expect(session.transport.memoryBytes()).toBe(131_072);

    const core: GroupCore = {
      session: () => session,
      install: () => {},
      recompile: lib => lib,
      kind: () => undefined,
    };
    const group = new WasmGroup(core, { name: 'demo' });
    expect(group.memoryBytes()).toBe(131_072);
    expect(sent.map(r => r.m)).toEqual(['hello', 'new-group']);
  });

  test('preserves WasmGroup as this for synchronous onReady and trace callbacks', () => {
    const { transport } = scriptedTransport(req => {
      if (req.m === 'broadcast') {
        return {
          ref: req.ref,
          ok: { broadcast: 'b-1', trace: ['trace-line'] },
        };
      }
      return { ref: req.ref, ok: {} };
    });
    const session = new Session(transport, emptyRegistry, false);
    const core: GroupCore = {
      session: () => session,
      install: () => {},
      recompile: lib => lib,
      kind: () => undefined,
    };
    let readyReceiver: unknown;
    let traceReceiver: unknown;
    const traced: string[] = [];
    const group = new WasmGroup(core, {
      name: 'demo',
      onReady() {
        readyReceiver = this;
      },
      trace(line) {
        traceReceiver = this;
        traced.push(line);
      },
    });
    group.broadcast({ name: 'ping' });
    expect(readyReceiver).toBe(group);
    expect(traceReceiver).toBe(group);
    expect(traced).toEqual(['trace-line']);
  });

  test('Live Runs negotiate without Target controls', () => {
    const { requests, session } = olderGuest(
      ['target-holds-v1'],
      ['live-runs-v1'],
    );
    expect(requests[2]).toContain('live-runs-v1');
    expect(session.liveRuns).toBe(true);
    expect(session.targetHolds).toBe(false);
  });

  test('Live Runs preserve pending declarations across a refused read and report instance loss', () => {
    let reads = 0;
    const { sent, transport } = scriptedTransport(
      ({ m, ref }) => {
        if (m === 'live-runs') {
          reads++;
          if (reads === 1) {
            return {
              ref,
              err: { kind: 'protocol error', detail: 'out of memory' },
            };
          }
          if (reads === 2) {
            return { ref, ok: { runs: [] } };
          }
          throw new InstanceLostError('trap');
        }
        return {
          ref,
          ok: m === 'pump' ? { state: 'idle', fuelUsed: 0, reports: [] } : {},
        };
      },
      { helloFeatures: ['live-runs-v1'] },
    );
    const kinds: ReturnType<typeof defineObjectKind>[] = [];
    const session = new Session(transport, { ...emptyRegistry, kinds }, false);
    const group = new WasmGroup(
      {
        session: () => session,
        install: () => {},
        recompile: lib => lib,
        kind: () => undefined,
      },
      { name: 'g' },
    );
    kinds.push(defineObjectKind({ name: 'late', props: {} }));
    expect(() => group.liveRuns()).toThrow('out of memory');
    expect(group.liveRuns()).toEqual([]);
    expect(group.pump(0n)).toMatchObject({
      state: 'idle',
      fuelUsed: 0,
      reports: [],
    });
    expect(sent.map(r => r.m)).toEqual([
      'hello',
      'new-group',
      'live-runs',
      'live-runs',
      'define-object-kind',
      'pump',
    ]);
    expect(() => group.liveRuns()).toThrow(InstanceLostError);
  });

  test('Batch Reload refuses missing evidence and never substitutes a successful empty review', () => {
    const { transport } = scriptedTransport(
      ({ m, ref }) => ({
        ref,
        ok: m === 'preflight-reload' ? { status: 'ready', plan: 'p1' } : {},
      }),
      { helloFeatures: ['group-exchanges-v1', 'batch-reload-v1'] },
    );
    const session = new Session(transport, emptyRegistry, false);
    const group = new WasmGroup(
      {
        session: () => session,
        install: () => {},
        recompile: lib => lib,
        kind: () => undefined,
      },
      { name: 'g' },
    );
    expect(() => group.preflightReload([])).toThrow(InstanceLostError);
  });

  test('a pre-Batch Reload guest keeps Live Runs and receives no batch exchange', () => {
    const { requests, session, group } = olderGuest(
      ['batch-reload-v1'],
      ['live-runs-v1'],
    );
    expect(session.liveRuns).toBe(true);
    const sent = requests.length;
    expect(() => group.preflightReload([])).toThrow('batch-reload-v1');
    expect(requests).toHaveLength(sent);
  });

  test('a pre-Live Runs guest keeps Target controls and receives no query', () => {
    const { requests, session, group } = olderGuest(
      ['live-runs-v1'],
      ['target-holds-v1', 'target-retirement-v1'],
    );
    expect(session.targetRetirement).toBe(true);
    expect(requests[0]).toContain('live-runs-v1');
    expect(requests[1]).not.toContain('live-runs-v1');
    const sent = requests.length;
    expect(() => group.liveRuns()).toThrow('live-runs-v1');
    expect(requests).toHaveLength(sent);
  });

  test('a pre-hold guest keeps its earlier features and receives no target controls', () => {
    const { requests, session, group } = olderGuest(
      ['target-holds-v1', 'target-retirement-v1'],
      ['object-elements-v1'],
    );
    expect(session.elements).toBe(true);
    expect(session.targetHolds).toBe(false);
    expect(session.targetRetirement).toBe(false);
    expect(requests[0]).toContain('target-retirement-v1');
    expect(requests[2]).toContain('object-elements-v1');
    expect(requests[2]).not.toContain('target-retirement-v1');
    expect(requests[2]).not.toContain('target-holds-v1');
    const sent = requests.length;
    expect(() => group.holdTarget(null!)).toThrow('target-holds-v1');
    expect(() => group.retireTarget(null!)).toThrow('target-retirement-v1');
    expect(requests).toHaveLength(sent);
  });

  test('a guest without causal cancellation keeps Live Runs and Target Retirement', () => {
    const { requests, session, group } = olderGuest(
      ['cancel-causal-work-v1'],
      ['live-runs-v1', 'target-holds-v1', 'target-retirement-v1'],
    );
    expect(session.liveRuns).toBe(true);
    expect(session.targetRetirement).toBe(true);
    expect(session.causalWork).toBe(false);
    expect(requests[0]).toContain('cancel-causal-work-v1');
    expect(requests[2]).not.toContain('cancel-causal-work-v1');
    const sent = requests.length;
    expect(() => group.cancelCausalWork(['d1'])).toThrow(
      'cancel-causal-work-v1',
    );
    expect(requests).toHaveLength(sent);
  });

  test('a pre-retirement guest keeps Target Holds and receives no retirement', () => {
    const { requests, session, group } = olderGuest(
      ['target-retirement-v1'],
      ['object-elements-v1', 'target-holds-v1'],
    );
    expect(session.targetHolds).toBe(true);
    expect(session.targetRetirement).toBe(false);
    expect(requests[2]).toContain('target-holds-v1');
    expect(requests[2]).not.toContain('target-retirement-v1');
    const sent = requests.length;
    expect(() => group.retireTarget(null!)).toThrow('target-retirement-v1');
    expect(requests).toHaveLength(sent);
  });

  test('refuses a fallback that advertises drains only after the probe', () => {
    expect(() => olderGuest(['broadcast-drained-v1'], [])).toThrow(
      'broadcast-drained-v1',
    );
  });

  test('requires acknowledgement of a requested drain feature', () => {
    const { transport } = scriptedTransport(() => ({ ref: 1, ok: {} }), {
      hello: defaultHello([], ['broadcast-drained-v1']),
    });
    expect(() => new Session(transport, emptyRegistry, false)).toThrow(
      'broadcast-drained-v1',
    );
  });

  test('refuses a guest missing a required feature on hello', () => {
    const { transport } = scriptedTransport(() => ({ ref: 1, ok: {} }), {
      hello: {
        protocol: 1,
        features: requiredFeatures.slice(1),
        language: '0.1',
        costModel: '0.1',
        unicode: '18.0.0',
        core: 'scripted/test',
        saveFormat: '1',
      },
    });
    expect(() => new Session(transport, emptyRegistry, false)).toThrow(
      InstanceLostError,
    );
  });

  for (const binary of [false, true]) {
    test(`rejects a corrupt drain before observing the final reply (binary=${binary})`, () => {
      for (const invalid of [
        { broadcast: 'b1', recipients: [] },
        { broadcast: 'b2', recipients: ['d1'] },
        { broadcast: 'b2', recipients: ['d2', 'd2'] },
        { broadcast: 'b2', recipients: ['b2'] },
        { broadcast: 'b2', recipients: ['d0'] },
        { broadcast: 'b01', recipients: [] },
        ...(binary
          ? []
          : [{ broadcast: 'b2' }, { broadcast: 'b2', recipients: null }]),
      ]) {
        const { sent, transport } = scriptedTransport(
          ({ ref }) => {
            const reply = {
              ref,
              ok: {
                state: 'idle',
                fuelUsed: 0,
                reports: [
                  {
                    kind: 'broadcast drained',
                    broadcast: 'b1',
                    recipients: ['d1'],
                  },
                  { kind: 'broadcast drained', ...invalid },
                ],
              },
            };
            return binary ? binaryBytes(reply) : reply;
          },
          {
            helloFeatures: binary ? [requestPumpFeature] : [],
          },
        );
        const session = new Session(transport, emptyRegistry, false);
        let observed = 0;
        for (let attempt = 0; attempt < 2; attempt++) {
          expect(() =>
            session.exchange(
              'pump',
              { group: 'g', now: '2026-10-10T12:00:00Z' },
              undefined,
              () => observed++,
            ),
          ).toThrow(InstanceLostError);
        }
        expect(observed).toBe(0);
        expect(sent.map(r => r.m)).toEqual(['hello', 'pump']);
      }
    });
  }

  test('a truncated JSON reply loses the Session even without a drain', () => {
    const { sent, transport } = scriptedTransport(() =>
      jsonBytes({ ref: 2, ok: {} }).slice(0, -1),
    );
    const session = new Session(transport, emptyRegistry, false);
    expect(() => session.exchange('pump', {})).toThrow(InstanceLostError);
    expect(() => session.exchange('save', {})).toThrow(InstanceLostError);
    expect(sent.map(r => r.m)).toEqual(['hello', 'pump']);
  });

  test('refuses a reply with a mismatched ref', () => {
    const { transport } = scriptedTransport(req => ({
      ref: req.ref + 99,
      ok: {},
    }));
    const session = new Session(transport, emptyRegistry, false);
    expect(() => session.exchange('ping', {})).toThrow(
      new InstanceLostError('The reply to ping has another ref'),
    );
  });

  test('refuses a binary exchange that ends with a JSON success', () => {
    const { transport } = scriptedTransport(
      req => ({
        ref: req.ref,
        ok: { state: 'idle', fuelUsed: 0, reports: [] },
      }),
      { helloFeatures: [requestPumpFeature] },
    );
    const session = new Session(transport, emptyRegistry, false);
    expect(session.requestPump).toBe(true);
    expect(() =>
      session.exchange('pump', { group: 'g', now: '1970-01-01T00:00:00Z' }),
    ).toThrow(
      new InstanceLostError('The binary exchange ended with a JSON success'),
    );
  });

  test('refuses an unnegotiated binary final reply', () => {
    const { transport } = scriptedTransport(req => binaryPumpOk(req.ref));
    const session = new Session(transport, emptyRegistry, false);
    expect(session.requestPump).toBe(false);
    expect(() =>
      session.exchange('pump', { group: 'g', now: '1970-01-01T00:00:00Z' }),
    ).toThrow(new InstanceLostError('Unnegotiated binary reply'));
  });

  test('refuses an unnegotiated binary need', () => {
    const { transport } = scriptedTransport(
      req =>
        binaryBytes({
          ref: req.ref,
          need: {
            m: 'release',
            script: 's',
            grant: 'api',
            now: '1970-01-01T00:00:00Z',
            reason: 'revoked',
          },
        }),
      { helloFeatures: [requestPumpFeature] },
    );
    const session = new Session(transport, emptyRegistry, false);
    expect(session.callbacks).toBe(false);
    expect(() =>
      session.exchange('pump', { group: 'g', now: '1970-01-01T00:00:00Z' }),
    ).toThrow(new InstanceLostError('Unnegotiated binary reply'));
  });

  test('refuses an unexpected need when no NeedHandler is supplied', () => {
    const { transport } = scriptedTransport(req => ({
      ref: req.ref,
      need: { m: 'trace' },
    }));
    const session = new Session(transport, emptyRegistry, false);
    expect(() => session.exchange('inspect', { group: 'g' })).toThrow(
      new InstanceLostError('inspect asked for an unexpected need'),
    );
  });
});

describe('WasmExchange combined() cancellation and protocol guards', () => {
  test('refuses combined() when request-pump-fields-v1 was not negotiated', () => {
    const { exchange } = makeExchange(req => ({ ref: req.ref, ok: {} }));
    const res = exchange.combined('request-pump', () => ({}), 0n);
    expect(res.admitted).toBe(false);
    if (!res.admitted) {
      expect(res.error).toBeInstanceOf(HostError);
      expect((res.error as HostError).code).toBe('invalid value');
    }
  });

  test('refuses a reply naming another correlation token', () => {
    const { exchange } = makeExchange(
      req =>
        binaryPumpOk(req.ref, {
          delivery: 'd-1',
          token: 999,
        }),
      { helloFeatures: [requestPumpFeature] },
    );
    const res = exchange.combined(
      'request-pump',
      () => ({ to: { script: 's' }, message: { name: 'go', args: [] } }),
      0n,
    );
    expect(res.admitted).toBe(false);
    if (!res.admitted) {
      expect(res.error).toBeInstanceOf(HostError);
      expect((res.error as HostError).message).toBe(
        'The reply names another correlation token',
      );
    }
  });

  test('refuses a combined reply that omits its delivery', () => {
    const { exchange } = makeExchange(req => binaryPumpOk(req.ref), {
      helloFeatures: [requestPumpFeature],
    });
    const res = exchange.combined(
      'request-pump',
      () => ({ to: { script: 's' }, message: { name: 'go', args: [] } }),
      0n,
    );
    expect(res.admitted).toBe(false);
    if (!res.admitted) {
      expect(res.error).toBeInstanceOf(HostError);
      expect((res.error as HostError).message).toBe(
        'The combined reply omitted its delivery',
      );
    }
  });

  test('refuses reentrant combined() and worker() calls during a callback', () => {
    let reentrantCombined: unknown;
    let reentrantWorker: unknown;
    const cap = defineCapability('api', {
      ping: {
        mode: 'immediate',
        args: [],
        result: shape.value,
        cost: { fuel: 1 },
        do: () => {
          reentrantCombined = exchange.combined('request-pump', () => ({}), 0n);
          try {
            exchange.worker('inspect');
          } catch (error) {
            reentrantWorker = error;
          }
          return text('ok');
        },
      },
    });
    const grant = cap.grant('all', undefined);
    const { exchange } = makeExchange(
      req => {
        if (req.m === 'request-pump') {
          return {
            ref: req.ref,
            delivery: 'd-1',
            token: 1,
            need: {
              m: 'op',
              call: 'c-1',
              script: 's',
              run: 'r-1',
              grant: 'api',
              operation: 'ping',
              segment: 'seg-1',
              now: '1970-01-01T00:00:00Z',
              args: [],
            },
          };
        }
        return binaryPumpOk(req.ref);
      },
      {
        helloFeatures: [requestPumpFeature],
        grants: { s: { api: grant } },
      },
    );

    const res = exchange.combined(
      'request-pump',
      () => ({ to: { script: 's' }, message: { name: 'go', args: [] } }),
      0n,
    );
    expect(res.admitted).toBe(true);
    expect(reentrantCombined).toMatchObject({ admitted: false });
    expect((reentrantCombined as { error: HostError }).error.code).toBe(
      'reentrant call',
    );
    expect(reentrantWorker).toBeInstanceOf(HostError);
    expect((reentrantWorker as HostError).code).toBe('reentrant call');
  });

  test('mid-callback abort before delivery arrives sends cancel-correlated', () => {
    const controller = new AbortController();
    const cap = defineCapability('api', {
      abortNow: {
        mode: 'immediate',
        args: [],
        result: shape.value,
        cost: { fuel: 1 },
        do: () => {
          controller.abort();
          return text('done');
        },
      },
    });
    const grant = cap.grant('all', undefined);
    const { exchange, sent } = makeExchange(
      req => {
        if (req.m === 'request-pump') {
          // Interim need WITHOUT delivery yet — aborting inside it must cancel by token.
          return {
            ref: req.ref,
            need: {
              m: 'op',
              call: 'c-1',
              script: 's',
              run: 'r-1',
              grant: 'api',
              operation: 'abortNow',
              segment: 'seg-1',
              now: '1970-01-01T00:00:00Z',
              args: [],
            },
          };
        }
        if (req.m === 'cancel-correlated') {
          return { ref: req.ref, ok: {} };
        }
        if (req.m === 'op-result') {
          return binaryPumpOk(req.ref, { delivery: 'd-1', token: 1 });
        }
        return { ref: req.ref, ok: {} };
      },
      {
        helloFeatures: [requestPumpFeature],
        grants: { s: { api: grant } },
      },
    );

    const res = exchange.combined(
      'request-pump',
      () => ({ to: { script: 's' }, message: { name: 'go', args: [] } }),
      0n,
      { signal: controller.signal },
    );
    expect(res.admitted).toBe(true);
    const cancel = sent.find(r => r.m === 'cancel-correlated');
    expect(cancel).toBeDefined();
    expect(intOf(field(cancel!.frame, 'token'))).toBe(1);
  });

  test('mid-callback abort after delivery arrives sends cancel-delivery', () => {
    const controller = new AbortController();
    const cap = defineCapability('api', {
      abortNow: {
        mode: 'immediate',
        args: [],
        result: shape.value,
        cost: { fuel: 1 },
        do: () => {
          controller.abort();
          return text('done');
        },
      },
    });
    const grant = cap.grant('all', undefined);
    const { exchange, sent } = makeExchange(
      req => {
        if (req.m === 'request-pump') {
          return {
            ref: req.ref,
            delivery: 'd-42',
            token: 1,
            need: {
              m: 'op',
              call: 'c-1',
              script: 's',
              run: 'r-1',
              grant: 'api',
              operation: 'abortNow',
              segment: 'seg-1',
              now: '1970-01-01T00:00:00Z',
              args: [],
            },
          };
        }
        if (req.m === 'cancel-delivery') {
          return { ref: req.ref, ok: {} };
        }
        return binaryPumpOk(req.ref);
      },
      {
        helloFeatures: [requestPumpFeature],
        grants: { s: { api: grant } },
      },
    );

    const res = exchange.combined(
      'request-pump',
      () => ({ to: { script: 's' }, message: { name: 'go', args: [] } }),
      0n,
      { signal: controller.signal },
    );
    expect(res.admitted).toBe(true);
    const cancel = sent.find(r => r.m === 'cancel-delivery');
    expect(cancel).toBeDefined();
    expect(textOf(field(cancel!.frame, 'delivery'))).toBe('d-42');
  });

  test('pre-aborted signal falls back to request, cancel-delivery, and pump', () => {
    const controller = new AbortController();
    controller.abort();
    const { exchange, sent } = makeExchange(
      req => {
        if (req.m === 'request') {
          return binaryBytes({ ref: req.ref, ok: { delivery: 'd-pre' } });
        }
        if (req.m === 'cancel-delivery') {
          return { ref: req.ref, ok: {} };
        }
        if (req.m === 'pump') {
          return binaryPumpOk(req.ref);
        }
        return { ref: req.ref, ok: {} };
      },
      { helloFeatures: [requestPumpFeature] },
    );

    const res = exchange.combined(
      'request-pump',
      () => ({ to: { script: 's' }, message: { name: 'go', args: [] } }),
      0n,
      { signal: controller.signal },
    );
    expect(res.admitted).toBe(true);
    if (res.admitted) {
      expect(res.requested.id).toBe('d-pre');
      expect(res.pump.ok).toBe(true);
    }
    expect(sent.map(r => r.m)).toEqual([
      'hello',
      'request',
      'cancel-delivery',
      'pump',
    ]);
  });

  test('error after delivery admission returns admitted: true with pump.ok: false', () => {
    let readyCount = 0;
    const cap = defineCapability('api', {
      step: {
        mode: 'immediate',
        args: [],
        result: shape.value,
        cost: { fuel: 1 },
        do: () => text('ok'),
      },
    });
    const grant = cap.grant('all', undefined);
    const { exchange } = makeExchange(
      req => {
        if (req.m === 'request-pump') {
          return {
            ref: req.ref,
            delivery: 'd-7',
            token: 1,
            need: {
              m: 'op',
              call: 'c-1',
              script: 's',
              run: 'r-1',
              grant: 'api',
              operation: 'step',
              segment: 'seg-1',
              now: '1970-01-01T00:00:00Z',
              args: [],
            },
          };
        }
        return {
          ref: req.ref,
          err: { kind: 'host error', code: 'clock backwards', detail: 'back' },
        };
      },
      {
        helloFeatures: [requestPumpFeature],
        grants: { s: { api: grant } },
        onReady: () => {
          readyCount++;
        },
      },
    );

    const res = exchange.combined(
      'request-pump',
      () => ({ to: { script: 's' }, message: { name: 'go', args: [] } }),
      0n,
    );
    expect(res.admitted).toBe(true);
    if (res.admitted) {
      expect(res.requested.id).toBe('d-7');
      expect(res.pump.ok).toBe(false);
      if (!res.pump.ok) {
        expect(res.pump.error).toBeInstanceOf(HostError);
        expect((res.pump.error as HostError).code).toBe('clock backwards');
      }
    }
    expect(readyCount).toBe(0); // scheduled on microtask while #combining was true
  });
});

describe('WasmExchange synchronous-start call deferral and needs', () => {
  test('defers synchronous call.answer during suspending start until exchange ends', () => {
    const cap = defineCapability('api', {
      fast: {
        mode: 'suspending',
        args: [],
        result: shape.value,
        cost: { fuel: 1 },
        start: call => {
          call.answer(num(42));
          // A second synchronous settlement while starting is ignored.
          call.fail(new ScriptError('late', 'ignored'));
        },
      },
    });
    const grant = cap.grant('all', undefined);
    const { exchange, sent } = makeExchange(
      req => {
        if (req.m === 'pump') {
          return {
            ref: req.ref,
            need: {
              m: 'op',
              call: 'c-sync',
              script: 's',
              run: 'r-1',
              grant: 'api',
              operation: 'fast',
              segment: 'seg-1',
              now: '1970-01-01T00:00:00Z',
              args: [],
            },
          };
        }
        if (req.m === 'op-result') {
          return {
            ref: req.ref,
            ok: { state: 'waiting', fuelUsed: 1, reports: [] },
          };
        }
        return { ref: req.ref, ok: {} };
      },
      { grants: { s: { api: grant } } },
    );

    exchange.pump(0n);
    expect(sent.map(r => r.m)).toEqual([
      'hello',
      'pump',
      'op-result',
      'answer',
    ]);
    const opResult = sent[2]!.frame;
    expect(plain(field(opResult, 'started'))).toBe(true);
    const answer = sent[3]!.frame;
    expect(textOf(field(answer, 'call'))).toBe('c-sync');
    expect(plain(field(answer, 'value'))).toBe(42);
  });

  test('abandoned ids beside an interim need abort the pending call signal', () => {
    let answer!: () => void;
    let signal: AbortSignal | undefined;
    let abortedBeforeTrace = false;
    const cap = defineCapability('api', {
      hold: {
        mode: 'suspending',
        args: [],
        result: shape.value,
        cost: { fuel: 1 },
        start: call => {
          signal = call.signal;
          answer = () => call.answer(num(42));
        },
      },
    });
    const grant = cap.grant('all', undefined);
    let step = 0;
    const { exchange } = makeExchange(
      req => {
        if (req.m === 'pump') {
          step++;
          if (step === 1) {
            return {
              ref: req.ref,
              need: {
                m: 'op',
                call: 'c-ab',
                script: 's',
                run: 'r-1',
                grant: 'api',
                operation: 'hold',
                segment: 'seg-1',
                now: '1970-01-01T00:00:00Z',
                args: [],
              },
            };
          }
          return {
            ref: req.ref,
            abandoned: ['c-ab'],
            need: { m: 'trace' },
          };
        }
        if (req.m === 'answer') {
          return {
            ref: req.ref,
            err: { kind: 'host error', code: 'out of memory' },
          };
        }
        if (req.m === 'trace-result') {
          abortedBeforeTrace = signal?.aborted ?? false;
        }
        return {
          ref: req.ref,
          ok: { state: 'idle', fuelUsed: 0, reports: [] },
        };
      },
      { grants: { s: { api: grant } } },
    );

    exchange.pump(0n);
    // The Host still owns a refused completion. Abandonment must reach it.
    expect(answer).toThrow('out of memory');
    expect(signal?.aborted).toBe(false);
    exchange.pump(1n);
    expect(signal?.aborted).toBe(true);
    expect(abortedBeforeTrace).toBe(true);
  });

  test('refuses an unsupported need name with InstanceLostError', () => {
    const { exchange } = makeExchange(req => ({
      ref: req.ref,
      need: { m: 'mystery' },
    }));
    expect(() => exchange.pump(0n)).toThrow(
      new InstanceLostError('Unsupported need mystery'),
    );
  });
});

describe('WasmExchange report settlement: climbed, rewind, stop, gone, errored', () => {
  test('climbed run end keeps the request pending until a non-climbed run end settles it', async () => {
    let pumpCount = 0;
    const { exchange } = makeExchange(req => {
      if (req.m === 'request') {
        return { ref: req.ref, ok: { delivery: 'd-climb' } };
      }
      if (req.m === 'pump') {
        pumpCount++;
        if (pumpCount === 1) {
          return {
            ref: req.ref,
            ok: {
              state: 'runnable',
              fuelUsed: 1,
              reports: [
                {
                  kind: 'run end',
                  run: 'r-child',
                  script: 'child',
                  delivery: 'd-climb',
                  outcome: 'completed',
                  climbed: true,
                },
              ],
            },
          };
        }
        return {
          ref: req.ref,
          ok: {
            state: 'idle',
            fuelUsed: 1,
            reports: [
              {
                kind: 'run end',
                run: 'r-parent',
                script: 'parent',
                delivery: 'd-climb',
                outcome: 'completed',
                result: 'from-parent',
              },
            ],
          },
        };
      }
      return { ref: req.ref, ok: {} };
    });

    const requested = exchange.ask({ to: { script: 'child' } }, { name: 'hi' });
    let settled = false;
    requested.result.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    const first = exchange.pump(0n);
    // `climbed` is internal wire metadata stripped from the public Report.
    expect('climbed' in first.reports[0]!).toBe(false);
    await Promise.resolve();
    expect(settled).toBe(false);

    exchange.pump(1n);
    const answer = await requested.result;
    expect(answer.asText()).toBe('from-parent');
  });

  test('rewind run discarded does not reject the request, while non-rewind rejects as stopped', async () => {
    let nextId = 0;
    let pumpCount = 0;
    const { exchange } = makeExchange(req => {
      if (req.m === 'request') {
        return { ref: req.ref, ok: { delivery: `d-${++nextId}` } };
      }
      if (req.m === 'pump') {
        pumpCount++;
        if (pumpCount === 1) {
          return {
            ref: req.ref,
            ok: {
              state: 'idle',
              fuelUsed: 0,
              reports: [
                {
                  kind: 'run started',
                  run: 'r-1',
                  script: 's',
                  delivery: 'd-1',
                  args: [],
                },
                {
                  kind: 'run started',
                  run: 'r-2',
                  script: 's',
                  delivery: 'd-2',
                  args: [],
                },
                {
                  kind: 'run discarded',
                  run: 'r-1',
                  script: 's',
                  reason: 'rewind',
                },
                {
                  kind: 'run discarded',
                  run: 'r-2',
                  script: 's',
                  reason: 'stopped',
                },
              ],
            },
          };
        }
        return {
          ref: req.ref,
          ok: {
            state: 'idle',
            fuelUsed: 0,
            reports: [
              {
                kind: 'run end',
                run: 'r-1-retry',
                script: 's',
                delivery: 'd-1',
                outcome: 'completed',
                result: 'rewound-ok',
              },
            ],
          },
        };
      }
      return { ref: req.ref, ok: {} };
    });

    const rewound = exchange.ask({ to: { script: 's' } }, { name: 'a' });
    const stopped = exchange.ask({ to: { script: 's' } }, { name: 'b' });

    let rewoundSettled = false;
    rewound.result.then(
      () => {
        rewoundSettled = true;
      },
      () => {
        rewoundSettled = true;
      },
    );

    exchange.pump(0n);
    const err = await settleError(stopped.result);
    expect(err).toBeInstanceOf(ScriptError);
    expect(err.code).toBe('send failed');
    expect(err.reason).toBe('stopped');
    expect(rewoundSettled).toBe(false);

    exchange.pump(1n);
    expect((await rewound.result).asText()).toBe('rewound-ok');
  });

  test('stop report settles droppedMessages and discardedRuns, and gone settles function gone', async () => {
    let nextId = 0;
    const { exchange } = makeExchange(req => {
      if (req.m === 'request') {
        return { ref: req.ref, ok: { delivery: `d-${++nextId}` } };
      }
      if (req.m === 'pump') {
        return {
          ref: req.ref,
          ok: {
            state: 'idle',
            fuelUsed: 0,
            gone: ['d-3'],
            reports: [
              {
                kind: 'run started',
                run: 'r-live',
                script: 's',
                delivery: 'd-1',
                args: [],
              },
              {
                kind: 'stop',
                script: 's',
                reason: 'shutdown',
                droppedMessages: ['d-2'],
                discardedRuns: ['r-live'],
              },
            ],
          },
        };
      }
      return { ref: req.ref, ok: {} };
    });

    const running = exchange.ask({ to: { script: 's' } }, { name: 'a' });
    const queued = exchange.ask({ to: { script: 's' } }, { name: 'b' });
    const fnCall = exchange.ask({ to: { script: 's' } }, { name: 'c' });

    exchange.pump(0n);

    expect((await settleError(running.result)).reason).toBe('stopped');
    expect((await settleError(queued.result)).reason).toBe('stopped');
    expect((await settleError(fnCall.result)).reason).toBe('function gone');
  });

  test('errored run end converts error map with shared scriptError and attaches error to send failed', async () => {
    const { exchange } = makeExchange(req => {
      if (req.m === 'request') {
        return { ref: req.ref, ok: { delivery: 'd-err' } };
      }
      if (req.m === 'pump') {
        return {
          ref: req.ref,
          ok: {
            state: 'idle',
            fuelUsed: 1,
            reports: [
              {
                kind: 'run end',
                run: 'r-1',
                script: 's',
                delivery: 'd-err',
                outcome: 'errored',
                error: {
                  code: 'boom',
                  message: 'bad input',
                  extra: 7,
                },
              },
            ],
          },
        };
      }
      return { ref: req.ref, ok: {} };
    });

    const req = exchange.ask({ to: { script: 's' } }, { name: 'fail' });
    const result = exchange.pump(0n);

    const endReport = result.reports[0]!;
    expect(endReport.kind).toBe('run end');
    if (endReport.kind === 'run end') {
      expect(endReport.error).toBeInstanceOf(ScriptError);
      expect(endReport.error!.code).toBe('boom');
      expect(endReport.error!.message).toBe('bad input');
      expect(endReport.error!.data).toEqual(map([['extra', num(7)]]));
    }

    const rejection = await settleError(req.result);
    expect(rejection.code).toBe('send failed');
    expect(rejection.reason).toBe('errored');
    expect(rejection.data.get('error').get('code').asText()).toBe('boom');
  });
});

const runEffect = (hookReturn: () => EffectResult) => {
  const cap = defineCapability(
    'tx',
    {
      write: {
        mode: 'immediate',
        segmentBound: true,
        args: [],
        result: shape.value,
        cost: { fuel: 1 },
        do: () => text('ok'),
      },
    },
    {
      begin: hookReturn,
      commit: () => ({ status: 'ok' }),
      rollback: () => ({ status: 'ok' }),
    },
  );
  const grant = cap.grant('all', undefined);
  let sentStatus: string | undefined;
  const { exchange } = makeExchange(
    req => {
      if (req.m === 'pump') {
        return {
          ref: req.ref,
          need: {
            m: 'effect',
            script: 's',
            run: 'r-1',
            grant: 'tx',
            segment: 'seg-1',
            phase: 'begin',
            now: '1970-01-01T00:00:00Z',
            grants: ['tx'],
          },
        };
      }
      if (req.m === 'effect-result') {
        sentStatus = textOf(field(req.frame, 'status'));
        return {
          ref: req.ref,
          ok: {
            state: 'idle',
            fuelUsed: 0,
            reports: [
              {
                kind: 'effect failure',
                script: 's',
                run: 'r-1',
                grant: 'tx',
                segment: 'seg-1',
                phase: 'begin',
                status: sentStatus,
              },
            ],
          },
        };
      }
      return { ref: req.ref, ok: {} };
    },
    { grants: { s: { tx: grant } } },
  );
  const pumped = exchange.pump(0n);
  return { sentStatus, report: pumped.reports[0]! };
};

describe('WasmExchange EffectResult validation matches segment-participant.ts', () => {
  test('rejects non-string detail as malformed lifecycle result', () => {
    const { sentStatus, report } = runEffect(() => ({
      status: 'ok',
      detail: 123 as unknown as string,
    }));
    expect(sentStatus).toBe('unknown');
    expect(report.kind).toBe('effect failure');
    if (report.kind === 'effect failure') {
      expect(report.detail).toBe('Error: Malformed lifecycle result');
    }
  });

  test('rejects invalid status as malformed lifecycle result', () => {
    const { sentStatus, report } = runEffect(() => ({
      status: 'bogus' as 'ok',
    }));
    expect(sentStatus).toBe('unknown');
    if (report.kind === 'effect failure') {
      expect(report.detail).toBe('Error: Malformed lifecycle result');
    }
  });

  test('uses shared hostDetail when lifecycle hook throws a non-Error value', () => {
    const { sentStatus, report } = runEffect(() => {
      throw Symbol('boom');
    });
    expect(sentStatus).toBe('unknown');
    if (report.kind === 'effect failure') {
      expect(report.detail).toBe('the Host threw Symbol(boom)');
    }
  });
});
