import { MUSICAL_CLOCK } from './standard-capabilities';
import {
  buildSetupGroup,
  musicalClockOf,
  tsCore,
  type CaseCore,
  MissingCapabilityError,
  shapeOf,
  type Setup,
  type OperationSpec,
} from './setup';
export type { Setup } from './setup';
import { SessionObjects } from './session/objects';
// Browser-safe Trace replay shared by corpus tooling and the debugger.
// Only the supplied source reader performs I/O. Replay events add no Trace lines.
import { readDisplayText, readReloadScripts } from './readers';
import { Stubs, hostFailure, type Stub } from './session/stubs';
import type { DebugPause, RecordedDebugChoice } from './debug';
import type { PumpResult } from './group';
import corpus from '../../../spec/data/corpus.toml';
import type { HttpImpl } from './http-capability';
import type { ObjectKind } from './objects';
import { PEER_KIND } from './peer-capability';
import { defineValueCapability, type ValueOperation } from './capabilities';
import {
  clockCapability,
  consoleCapability,
  calendarCapability,
  localeCapability,
  sqliteCapability,
  storeCapability,
  timerCapability,
  userCapability,
  musicalClockCapability,
  httpCapability,
  peerCapability,
  peerKind,
  type HostObject,
  ScriptError,
  type Call,
  type CapabilityDef,
  type SegmentContext,
  type SegmentCoordinator,
  type SqlRows,
  type SqliteBinding,
  type EffectResult,
  HostError,
  LoadError,
  type Library,
  NotImplementedError,
  parseInstant,
  readDisplay,
  map,
  nothing,
  num,
  text,
  type TsGroup,
  type Value,
} from './index';
import { traceValue } from './trace';

type RecordSpec = {
  ids?: string[];
  input: boolean;
  key?: { filled?: boolean; key: string }[];
  name: string;
};
const records = new Map<string, RecordSpec>(
  (corpus.record as RecordSpec[]).map(r => [r.name, r]),
);

/** A case uses a Host Input this Core doesn't implement yet. */
export class DeferredCaseError extends Error {
  override name = 'DeferredCaseError';
}

type Parsed = {
  fields: Map<string, string>;
  ids: string[];
  input: boolean;
  name: string;
};

/** A Trace line's record: its name, ids and key=value fields, by corpus.toml's keys. */
export const parseRecord = (line: string): Parsed => {
  const input = line.startsWith('> ');
  const body = input ? line.slice(2) : line;
  const space = body.indexOf(' ');
  const name = space < 0 ? body : body.slice(0, space);
  const rest = space < 0 ? '' : body.slice(space + 1);
  const keys = new Set((records.get(name)?.key ?? []).map(k => k.key));
  // Field markers occur only outside display Values. Host text may itself
  // contain known keys, and maps, lists and Function Values can nest them.
  const starts: [number, string][] = [];
  let quoted = false;
  let depth = 0;
  for (let at = 0; at < rest.length; at++) {
    const c = rest[at]!;
    if (quoted) {
      if (c === '\\') {
        at++;
      } else if (c === '"') {
        quoted = false;
      }
      continue;
    }
    if (c === '"') {
      quoted = true;
    } else if ('[{<'.includes(c)) {
      depth++;
    } else if (']}>'.includes(c)) {
      depth--;
    } else if (depth === 0 && (at === 0 || rest[at - 1] === ' ')) {
      const candidate = /^[a-z][a-z-]*=/.exec(rest.slice(at));
      if (candidate) {
        const key = candidate[0].slice(0, -1);
        if (keys.has(key)) {
          starts.push([at, key]);
        }
      }
    }
  }
  const head = starts.length
    ? rest.slice(0, starts[0]![0]).trim()
    : rest.trim();
  const ids = head ? head.split(' ') : [];
  const fields = new Map<string, string>();
  starts.forEach(([at, key], i) => {
    const end = i + 1 < starts.length ? starts[i + 1]![0] - 1 : rest.length;
    fields.set(key, rest.slice(at + key.length + 1, end));
  });
  return { name, ids, fields, input };
};

/**
 * Whether the Core's line matches the case's. A Host Input line may leave out
 * its `filled` keys and the ids the Core assigns.
 */
export const same = (expected: string, actual: string): boolean => {
  if (expected === actual) {
    return true;
  }
  if (!expected.startsWith('> ') || !actual.startsWith('> ')) {
    return false;
  }
  const e = parseRecord(expected);
  const a = parseRecord(actual);
  if (
    e.name !== a.name ||
    (e.ids.length && e.ids.join(' ') !== a.ids.join(' '))
  ) {
    return false;
  }
  const filled = new Set(
    (records.get(a.name)?.key ?? []).filter(k => k.filled).map(k => k.key),
  );
  for (const [key, value] of a.fields) {
    if (
      e.fields.get(key) !== value &&
      !(filled.has(key) && !e.fields.has(key))
    ) {
      return false;
    }
  }
  return [...e.fields.keys()].every(key => a.fields.has(key));
};

const rememberFunctions = (value: Value, functions: Map<string, Value>) => {
  const work = [value];
  while (work.length) {
    const current = work.pop()!;
    if (current.kind === 'function') {
      functions.set(current.toString(), current);
      for (const [, value] of current.asFunction()!.captures) {
        work.push(value);
      }
    } else if (current.kind === 'list') {
      for (const value of valuesOf(current)) {
        work.push(value);
      }
    } else if (current.kind === 'map') {
      for (const [, value] of current.entries()) {
        work.push(value);
      }
    }
  }
};

// A value in the display form, or a deferral for a kind this Core can't read yet.
const read = (
  text: string,
  resolve?: (kind: string, id: string) => HostObject | undefined,
  resolveFunction?: (display: string) => Value | undefined,
): Value => {
  try {
    return readDisplay(text, resolve, resolveFunction);
  } catch (error) {
    throw new DeferredCaseError(
      `a value it can't read yet, ${text}: ${(error as Error).message}`,
    );
  }
};
const fireStub = (
  stubs: Stubs,
  key: string,
  call: Call<unknown>,
  crossing: (id: string) => void,
  recorded?: Stub,
) => {
  try {
    stubs.take(key, call, false, recorded);
  } finally {
    crossing(call.id);
  }
};

const startStub = (
  stubs: Stubs,
  key: string,
  call: Call<unknown>,
  calls: Map<string, Call<unknown>>,
  crossing: (id: string) => void,
  recorded?: Stub,
) => {
  try {
    stubs.start(key, call, recorded);
    calls.set(call.id, call);
  } finally {
    crossing(call.id);
  }
};

// The runner's Host functions (chapter 11, Stubs): an immediate call takes
// the next Stub for its Operation, and a fire-and-forget one takes one if
// there is one.
const capabilitiesOf = (
  setup: Setup,
  stubs: Stubs,
  calls: Map<string, Call<unknown>>,
  crossing: (id: string) => void,
  receive: (value: Value) => void,
  recordedCall: (call: Call<unknown>) => Stub | undefined,
  lifecycle: (
    context: SegmentContext<unknown>,
    phase: 'begin' | 'commit' | 'rollback',
  ) => EffectResult,
  coordinator: () => SegmentCoordinator,
  called: (key: string) => void,
  callers: ReadonlyMap<string, Value> = new Map(),
): Map<string, ReturnType<typeof defineValueCapability>> => {
  // A Capability one of whose Grants names a coordinator maps every binding
  // to one; the others keep a plain lifecycle (ADR 0069).
  const coordinated = new Set(
    (setup.scripts ?? []).flatMap(script =>
      Object.entries(script.grants ?? {})
        .filter(([, g]) => g.coordinator !== undefined)
        .map(([granted, g]) => g.capability ?? granted),
    ),
  );
  const byCapability = new Map<string, OperationSpec[]>();
  for (const op of setup.operations ?? []) {
    byCapability.set(op.capability, [
      ...(byCapability.get(op.capability) ?? []),
      op,
    ]);
  }
  const out = new Map<string, ReturnType<typeof defineValueCapability>>();
  for (const [name, ops] of byCapability) {
    const operations: Record<string, ValueOperation<unknown>> = {};
    for (const op of ops) {
      const key = `${name}.${op.name}`;
      const base = {
        args: (op.args ?? []).map(shapeOf),
        ...(op.scope === undefined ? {} : { scope: op.scope }),
        ...(op.segmentBound === undefined
          ? {}
          : { segmentBound: op.segmentBound }),
        ...(op.command === undefined ? {} : { command: op.command }),
        // defineValueCapability refuses a value the mode can't take.
        ...(op.metering === undefined
          ? {}
          : { metering: op.metering as 'read-only' }),
        ...(op.labels === undefined ? {} : { labels: op.labels }),
        // defineValueCapability refuses it on a fire-and-forget Operation.
        ...(op.ask === undefined ? {} : { ask: op.ask }),
        cost: { fuel: op.cost?.fuel ?? 0, alloc: op.cost?.alloc ?? 0 },
        ...(op.result === undefined ? {} : { result: shapeOf(op.result) }),
        ...(op.errors
          ? {
              errors: op.errors.map(e => ({
                code: e.code,
                fields: Object.fromEntries(
                  (e.fields ?? []).map(f => [
                    f.key,
                    f.optional
                      ? { shape: shapeOf(f.shape), optional: true as const }
                      : shapeOf(f.shape),
                  ]),
                ),
              })),
            }
          : {}),
      };
      operations[op.name] =
        op.mode === 'suspending'
          ? {
              ...base,
              mode: 'suspending',
              ...(op.maxPending === undefined
                ? {}
                : { maxPendingMs: op.maxPending }),
              // Only a Stub's charge; `answer` and `fail` lines settle it.
              start: (call, ...args) => {
                called(key);
                args.forEach(receive);
                startStub(
                  stubs,
                  key,
                  call,
                  calls,
                  crossing,
                  recordedCall(call),
                );
              },
            }
          : op.mode === 'immediate'
            ? {
                ...base,
                mode: 'immediate',
                do: (call, ...args) => {
                  called(key);
                  args.forEach(receive);
                  try {
                    return stubs.take(key, call, true, recordedCall(call));
                  } finally {
                    crossing(call.id);
                  }
                },
              }
            : {
                ...base,
                mode: 'fire-and-forget',
                fire: (call, ...args) => {
                  called(key);
                  args.forEach(receive);
                  fireStub(stubs, key, call, crossing, recordedCall(call));
                },
              };
    }
    out.set(
      name,
      defineValueCapability(
        name,
        operations,
        coordinated.has(name)
          ? { coordinator }
          : ops.some(op => op.segmentBound)
            ? {
                begin: context => lifecycle(context, 'begin'),
                commit: context => lifecycle(context, 'commit'),
                rollback: context => lifecycle(context, 'rollback'),
              }
            : undefined,
      ),
    );
  }
  for (const standard of setup.standard ?? []) {
    const { capability } = standard;
    if (out.has(capability)) {
      throw new HostError(
        'invalid value',
        `Duplicate Capability ${capability}`,
      );
    }
    const costs = Object.fromEntries(
      Object.entries(standard.costs ?? {}).map(([name, cost]) => [
        name,
        {
          fuel: cost.fuel ?? 0,
          ...(cost.alloc === undefined ? {} : { alloc: cost.alloc }),
        },
      ]),
    );
    if (capability === 'clock') {
      const clock = clockCapability(costs);
      const op = clock.operations.get('now')!;
      if (op.mode === 'immediate') {
        out.set(
          capability,
          defineValueCapability('clock', {
            now: {
              ...op,
              do: call => {
                try {
                  return op.do({ ...call, binding: undefined });
                } finally {
                  crossing(call.id);
                }
              },
            },
          }),
        );
      }
    } else if (capability === 'timer') {
      out.set(
        capability,
        timerCapability(
          {
            schedule: call =>
              fireStub(
                stubs,
                'timer.schedule',
                call,
                crossing,
                recordedCall(call),
              ),
            cancel: call =>
              fireStub(
                stubs,
                'timer.cancel',
                call,
                crossing,
                recordedCall(call),
              ),
          },
          costs,
          // A Grant naming a coordinator gets the Segment-bound form (ADR 0205).
          coordinated.has('timer') ? { coordinator } : undefined,
        ),
      );
    } else if (capability === 'calendar') {
      const answer = (operation: string, call: Call<string>): Value => {
        try {
          return stubs.take(
            `calendar.${operation}`,
            call,
            true,
            recordedCall(call),
          );
        } finally {
          crossing(call.id);
        }
      };
      out.set(
        capability,
        calendarCapability(
          {
            today: call => answer('today', call),
            now: call => answer('now', call),
            toCivil: call => answer('toCivil', call),
            toInstant: call => answer('toInstant', call),
            offset: call => answer('offset', call),
            zone: call => answer('zone', call),
          },
          costs,
        ),
      );
    } else if (capability === 'locale') {
      const answer = (operation: string, call: Call<string>): Value => {
        try {
          return stubs.take(
            `locale.${operation}`,
            call,
            true,
            recordedCall(call),
          );
        } finally {
          crossing(call.id);
        }
      };
      out.set(
        capability,
        localeCapability(
          {
            compare: call => answer('compare', call),
            rank: call => answer('rank', call),
            upper: call => answer('upper', call),
            lower: call => answer('lower', call),
            numberSymbols: call => answer('numberSymbols', call),
            monthNames: call => answer('monthNames', call),
            dayNames: call => answer('dayNames', call),
            tag: call => answer('tag', call),
          },
          costs,
        ),
      );
    } else if (capability === 'console') {
      out.set(
        capability,
        consoleCapability(
          {
            write: (call, value) => {
              receive(value);
              fireStub(
                stubs,
                'console.write',
                call,
                crossing,
                recordedCall(call),
              );
            },
            read: call =>
              startStub(
                stubs,
                'console.read',
                call,
                calls,
                crossing,
                recordedCall(call),
              ),
          },
          costs,
        ),
      );
    } else if (capability === 'store') {
      // The runner keeps no Store: each call takes its Stub, and each hook
      // its `stub-effect` line, as any Segment-bound Grant's do.
      const answer = (operation: string, call: Call<string>): Value => {
        try {
          return stubs.take(
            `store.${operation}`,
            call,
            true,
            recordedCall(call),
          );
        } finally {
          crossing(call.id);
        }
      };
      const nothingStub = (operation: string, call: Call<string>) => {
        if (answer(operation, call).kind !== 'nothing') {
          throw new Error(`A store.${operation} Stub must give nothing`);
        }
      };
      out.set(
        capability,
        storeCapability(
          {
            begin: context => lifecycle(context, 'begin'),
            commit: context => lifecycle(context, 'commit'),
            rollback: context => lifecycle(context, 'rollback'),
            release: () => {},
            watch: call => nothingStub('watch', call),
            unwatch: call => nothingStub('unwatch', call),
            get: call => answer('get', call),
            set: call => nothingStub('set', call),
            delete: call => nothingStub('delete', call),
            keys: call => answer('keys', call),
            increment: call => answer('increment', call),
            swap: call => {
              const given = answer('swap', call).asBool();
              if (given === undefined) {
                throw new Error('A store.swap Stub must give a boolean');
              }
              return given;
            },
          },
          costs,
        ) as CapabilityDef<unknown>,
      );
    } else if (capability === 'sqlite') {
      // The runner keeps no database: each Stub stands for the
      // implementation's answer, which the Core converts, and each database
      // has one coordinator whose hooks take `stub-effect` lines.
      const answer = (operation: string, call: Call<SqliteBinding>): Value => {
        try {
          // A recorded call holds the converted answer, not the
          // implementation's, so only a Stub can stand for it.
          if (recordedCall(call) && !stubs.queued(`sqlite.${operation}`)) {
            throw new DeferredCaseError('replaying sqlite from a live Host');
          }
          return stubs.take(`sqlite.${operation}`, call, true);
        } finally {
          crossing(call.id);
        }
      };
      // As a driver steps: one step before a Stub's error, and one per row
      // up to max, then the completion check or the probe past max.
      const stepped = (
        operation: string,
        call: Call<SqliteBinding>,
        max: number,
        beforeStep: () => void,
      ): SqlRows => {
        let given: Value;
        try {
          given = answer(operation, call);
        } catch (error) {
          // A Stub's refused charge is no step; its error is one.
          if ((error as Error).name !== 'LimitReached') {
            beforeStep();
          }
          throw error;
        }
        const result = sqlRowsOf(given);
        for (let i = 0; i <= Math.min(result.rows.length, max); i++) {
          beforeStep();
        }
        return result;
      };
      const nothingStub = (operation: string, call: Call<SqliteBinding>) => {
        if (answer(operation, call).kind !== 'nothing') {
          throw new Error(`A sqlite.${operation} Stub must give nothing`);
        }
      };
      const databases = new Map<string, SegmentCoordinator>();
      out.set(
        capability,
        sqliteCapability(
          {
            coordinator: database => {
              if (!databases.has(database)) {
                databases.set(database, {
                  begin: context => lifecycle(context, 'begin'),
                  commit: context => lifecycle(context, 'commit'),
                  rollback: context => lifecycle(context, 'rollback'),
                });
              }
              return databases.get(database)!;
            },
            query: (call, _sql, _params, max, beforeStep) =>
              stepped('query', call, max, beforeStep),
            change: (call, _sql, _params, max, beforeStep) =>
              stepped('change', call, max, beforeStep) as SqlRows & {
                changes: number;
              },
            begin: call => nothingStub('begin', call),
            commit: call => nothingStub('commit', call),
            rollback: call => nothingStub('rollback', call),
          },
          costs,
          standard.perStep ?? 0,
        ) as CapabilityDef<unknown>,
      );
    } else if (capability === MUSICAL_CLOCK) {
      // The Group's musical clock (chapter 9): each `wait` waits for the
      // Trace's `answer` or `fail`, as a scripted Transport would end it.
      out.set(
        capability,
        musicalClockCapability(
          {
            wait: call =>
              startStub(
                stubs,
                `${MUSICAL_CLOCK}.wait`,
                call,
                calls,
                crossing,
                recordedCall(call),
              ),
          },
          costs,
        ),
      );
    } else if (capability === 'user') {
      const prompt = (operation: string, call: Call<unknown>) =>
        startStub(
          stubs,
          `user.${operation}`,
          call,
          calls,
          crossing,
          recordedCall(call),
        );
      out.set(
        capability,
        userCapability(
          {
            confirm: call => prompt('confirm', call),
            choose: call => prompt('choose', call),
            enter: call => prompt('enter', call),
            notify: call =>
              fireStub(
                stubs,
                'user.notify',
                call,
                crossing,
                recordedCall(call),
              ),
          },
          costs,
        ),
      );
    } else if (capability === 'http') {
      // The runner keeps no listener: `serve` waits for an answer, and
      // `unserve` and `respond` take a Stub that gives Nothing. `fetch`
      // makes no request: it waits for an answer. The case's costs say
      // which Operations its Host offers.
      const nothingStub = (operation: string, call: Call<unknown>) => {
        try {
          const given = stubs.take(
            `http.${operation}`,
            call,
            true,
            recordedCall(call),
          );
          if (given.kind !== 'nothing') {
            throw new Error(`An http.${operation} Stub must give nothing`);
          }
        } finally {
          crossing(call.id);
        }
      };
      const server = ['serve', 'unserve', 'respond'].some(op =>
        Object.hasOwn(costs, op),
      );
      const client = Object.hasOwn(costs, 'fetch');
      out.set(
        capability,
        httpCapability(
          {
            ...(client
              ? {
                  fetch: (call: Call<unknown>) =>
                    startStub(
                      stubs,
                      'http.fetch',
                      call,
                      calls,
                      crossing,
                      recordedCall(call),
                    ),
                }
              : {}),
            ...(server || !client
              ? {
                  serve: (call: Call<unknown>) =>
                    startStub(
                      stubs,
                      'http.serve',
                      call,
                      calls,
                      crossing,
                      recordedCall(call),
                    ),
                  unserve: (call: Call<unknown>) =>
                    nothingStub('unserve', call),
                  respond: (call: Call<unknown>) =>
                    nothingStub('respond', call),
                }
              : {}),
          } as HttpImpl,
          costs,
        ),
      );
    } else if (capability === 'peer') {
      // The runner plays the other side of one Remote Send per case
      // (chapter 11, Stubs): `expose`, `reach` and `call` wait for `answer`
      // and `fail` lines, `post` takes fire-and-forget Stubs, `unexpose` a
      // Stub that gives Nothing, and `caller` the Caller Identity of the
      // line whose Delivery started the Run.
      const waiting = (operation: string) => (call: Call<unknown>) => {
        called(`peer.${operation}`);
        startStub(
          stubs,
          `peer.${operation}`,
          call,
          calls,
          crossing,
          recordedCall(call),
        );
      };
      out.set(
        capability,
        peerCapability(
          {
            expose: waiting('expose'),
            reach: waiting('reach'),
            call: waiting('call'),
            post: call =>
              fireStub(stubs, 'peer.post', call, crossing, recordedCall(call)),
            unexpose: call => {
              try {
                const given = stubs.take(
                  'peer.unexpose',
                  call,
                  true,
                  recordedCall(call),
                );
                if (given.kind !== 'nothing') {
                  throw new Error('A peer.unexpose Stub must give nothing');
                }
              } finally {
                crossing(call.id);
              }
            },
            caller: call => {
              try {
                const recorded = recordedCall(call)?.value;
                return (
                  recorded ??
                  (call.delivery === undefined
                    ? undefined
                    : callers.get(call.delivery)) ??
                  nothing
                );
              } finally {
                crossing(call.id);
              }
            },
          },
          costs,
        ),
      );
    } else {
      throw new DeferredCaseError(`the Standard Capability ${capability}`);
    }
  }
  return out;
};

// What a `sqlite` Stub stands for (chapter 11, Stubs): the implementation's
// `{columns, rows, changes}`, with each SQL value as `params` would bind it.
// Anything else is passed on as a value no implementation may give, for the
// Core to refuse.
const notSql = Object.freeze({ notSql: true });
const sqlOf = (v: Value): unknown => {
  switch (v.kind) {
    case 'nothing':
      return null;
    case 'text':
      return v.asText()!;
    case 'bytes':
      return v.asBytes()!;
    case 'number': {
      const canonical = v.asDecimal()!.toString();
      if (!canonical.includes('.')) {
        const n = BigInt(canonical);
        if (n >= -(2n ** 63n) && n < 2n ** 63n) {
          return n;
        }
      }
      return Number(canonical);
    }
    case 'map': {
      const entries = v.entries();
      const t =
        entries.length === 1 && entries[0]![0] === 'real'
          ? entries[0]![1].asText()
          : undefined;
      if (t === undefined) {
        return notSql;
      }
      if (t === 'NaN' || t === 'Infinity' || t === '-Infinity') {
        return Number(t);
      }
      if (!/^-?\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?$/.test(t)) {
        throw new Error(`A sqlite Stub's real must be decimal text: ${t}`);
      }
      return Number(t);
    }
    default:
      return notSql;
  }
};
const sqlListOf = (v: Value, item: (v: Value) => unknown): unknown =>
  v.kind === 'list' ? valuesOf(v).map(item) : notSql;
const sqlRowsOf = (stub: Value): SqlRows => {
  if (stub.kind !== 'map') {
    return notSql as unknown as SqlRows;
  }
  const entries = new Map(stub.entries());
  const changes = entries.get('changes');
  return {
    columns: entries.has('columns')
      ? sqlListOf(entries.get('columns')!, c => c.asText() ?? notSql)
      : undefined,
    rows: entries.has('rows')
      ? sqlListOf(entries.get('rows')!, row => sqlListOf(row, sqlOf))
      : undefined,
    ...(changes
      ? {
          changes:
            changes.kind === 'number'
              ? Number(changes.asDecimal()!.toString())
              : notSql,
        }
      : {}),
  } as unknown as SqlRows;
};

const valuesOf = (list: Value): Value[] =>
  Array.from({ length: list.length }, (_, i) => list.index(i + 1));

const isCrossing = (line: string) => /^(call|prop|effect) /.test(line);

const replayBatchReload = (group: TsGroup, r: Parsed, index: number) => {
  const scripts = readReloadScripts(r.fields.get('scripts')!);
  const review = group.preflightReload(
    scripts.map(({ name, source }) => ({ name, source })),
  );
  if (
    review.status !== 'ready' ||
    review.changes.length !== scripts.length ||
    review.changes.some(
      ({ script, identity }, i) =>
        script !== scripts[i]!.name || identity !== scripts[i]!.identity,
    )
  ) {
    throw new Error(
      'Batch Reload does not match the recorded Scripts and identities',
    );
  }
  const id = `replay-${index}`;
  const attempt = group.prepareReload(review.plan, id);
  if (attempt.status !== 'prepared') {
    throw new Error('Stale Batch Reload during replay');
  }
  attempt.publish();
  group.releaseReloadAttempt(id);
};

// Make a `cancel-run` or `rewind-run` line's call on its Run's Script.
const landRunInput = (group: TsGroup, r: Parsed) => {
  const script = group.script(r.ids[0]!.split('/r')[0]!)!;
  if (r.name === 'rewind-run') {
    script.rewindRun(r.ids[0]!);
  } else {
    script.cancelRun(r.ids[0]!);
  }
};

/** Replay a case's Host Inputs, giving the Trace the Core wrote. */
const driveReplay = function* (
  readSource: (file: string) => string,
  setup: Setup,
  lines: readonly string[],
  {
    restoreBetweenPumps = false,
    configureDebug,
    debugChoice = false,
    trace = [],
    incremental = false,
    core = tsCore,
  }: {
    configureDebug?: (group: TsGroup) => void;
    core?: CaseCore;
    debugChoice?: boolean;
    incremental?: boolean;
    restoreBetweenPumps?: boolean;
    trace?: string[];
  } = {},
): Generator<
  ReplayEvent | ReplayReady,
  string[],
  ReplayAction | string | undefined
> {
  // A Debugger Choice needs the TS debugger's tooling hook (ADR 0196).
  if (debugChoice && !configureDebug) {
    throw new Error('Replaying a debug-choice needs configureDebug');
  }
  const refuseDebugChoice = (line: string) => {
    if (!debugChoice && line.startsWith('> debug-choice ')) {
      throw new Error(
        "A Trace with a debug-choice replays only in the TS debugger's replay (ADR 0196)",
      );
    }
  };
  lines.forEach(refuseDebugChoice);
  let hidden = false;
  const hiddenTrace: string[] = [];
  const adopted = new Set<string>();
  const saveNames = new Map<string, string>();
  let visibleSaves = 0;
  // Each Remote Send's Caller Identity, by the delivery id its line made.
  const callers = new Map<string, Value>();
  const writeTrace = (line: string) => {
    if (line.startsWith('> deliver ') || line.startsWith('> request ')) {
      // The Core never sees a Caller Identity; the runner writes it.
      const caller = callers.get(line.split(' ', 3)[2]!);
      if (caller) {
        line = `${line} caller=${traceValue(caller)}`;
      }
    }
    if (hidden) {
      hiddenTrace.push(line);
      return;
    }
    if (restoreBetweenPumps && line.startsWith('> settle ')) {
      const r = parseRecord(line);
      if (r.fields.get('how') === 'adopt' && adopted.delete(r.ids[0]!)) {
        return;
      }
    }
    if (restoreBetweenPumps && line.startsWith('> save ')) {
      const actual = parseRecord(line).ids[0]!;
      const visible = `s${++visibleSaves}`;
      saveNames.set(actual, visible);
      line = `> save ${visible}`;
    } else if (restoreBetweenPumps && line.startsWith('> restore ')) {
      const actual = parseRecord(line).fields.get('from')!;
      line = line.replace(
        `from=${actual}`,
        `from=${saveNames.get(actual) ?? actual}`,
      );
    }
    trace.push(line);
  };
  const functions = new Map<string, Value>();
  const receive = (value: Value) => rememberFunctions(value, functions);
  let group: TsGroup;
  const sessionObjects = setup.sessionObjects?.length
    ? new SessionObjects(() => {}, setup.sessionObjects)
    : null;
  const landedLines = new Set<number>();
  // Urgent controls and refused inputs following a crossing are replayed from
  // inside its Host function, rather than by the outer loop (chapter 11).
  const atCrossings = new Map<string, Parsed[][]>();
  const crossingLines = new Set<number>();
  const crossingInputIndices = new Map<Parsed, number>();
  let targetFIFO = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!isCrossing(lines[i]!)) {
      continue;
    }
    const record = parseRecord(lines[i]!);
    const key =
      record.name === 'call'
        ? record.ids[0]!
        : record.name === 'effect'
          ? `${record.ids[0]}.${record.fields.get('grant')}.${record.fields.get('phase')}`
          : `${record.fields.get('object')}:${record.fields.get('name')}:${record.fields.get('op')}`;
    const inputs: Parsed[] = [];
    let j = i + 1;
    while (j < lines.length) {
      const line = lines[j]!;
      if (!line || line.startsWith('#')) {
        j++;
        continue;
      }
      // Finalization publishes scope/Segment/Run records before landing inputs
      // queued by its Host callback. Keep those inputs at the last crossing.
      if (!line.startsWith('> ')) {
        if (isCrossing(line) || line.startsWith('pumped ')) {
          break;
        }
        j++;
        continue;
      }
      let next = j + 1;
      while (
        next < lines.length &&
        (!lines[next] || lines[next]!.startsWith('#'))
      ) {
        next++;
      }
      const refused = lines[next]?.startsWith('refused ');
      if (
        !refused &&
        !line.startsWith('> stop ') &&
        !line.startsWith('> cancel-run ') &&
        !line.startsWith('> block-target ') &&
        !line.startsWith('> rewind-run ')
      ) {
        break;
      }
      if (parseRecord(line).fields.has('pc')) {
        break;
      }
      const input = parseRecord(line);
      if (input.name === 'block-target') {
        // Releases have no early record. Replay those preceding the paired
        // FIFO line before issuing this callback's hold or cancellation.
        for (let k = Math.max(j + 1, targetFIFO); k < lines.length; k++) {
          const queued = lines[k]!;
          if (queued.startsWith('> pump ')) {
            break;
          }
          if (queued.startsWith('> release-target ')) {
            const release = parseRecord(queued);
            inputs.push(release);
            crossingInputIndices.set(release, k);
            crossingLines.add(k);
          } else if (/^> (hold|cancel)-target .* blocked=yes$/.test(queued)) {
            targetFIFO = k + 1;
            break;
          }
        }
      }
      crossingInputIndices.set(input, j);
      inputs.push(input);
      crossingLines.add(j++);
    }
    const queue = atCrossings.get(key) ?? [];
    queue.push(inputs);
    atCrossings.set(key, queue);
  }
  const crossing = (key: string) => {
    for (const r of atCrossings.get(key)?.shift() ?? []) {
      // A Host callback cannot suspend replay; these inputs complete or refuse
      // synchronously through the same handler as ordinary Host Inputs.
      const step = applyInput(r, crossingInputIndices.get(r)!, 0).next();
      if (!step.done) {
        throw new Error('A crossing input suspended replay');
      }
    }
  };
  // The Host Objects case.toml lists, made before the first Host Input, with
  // their properties' values, which the runner's Get reads and Set writes.
  const made = new Map<string, HostObject>();
  const props = new Map<string, Map<string, Value>>();
  const resolveObject = (kind: string, id: string) => made.get(`${kind} ${id}`);
  // A Stub's value that names an object its Operation makes is read when
  // the call takes it, after the object is made (ADR 0152).
  const stubValue = (
    text: string,
  ): { value: Value } | { later: () => Value } => {
    try {
      return { value: value(text) };
    } catch (error) {
      if (!setup.objects?.some(o => o.madeBy)) {
        throw error;
      }
      return { later: () => value(text) };
    }
  };
  const madeProps = (o: NonNullable<Setup['objects']>[number]) => {
    props.set(
      `${o.kind} ${o.id}`,
      new Map(
        Object.entries(o.props ?? {}).map(([name, text]) => [
          name,
          value(text),
        ]),
      ),
    );
  };
  const value = (text: string) =>
    read(text, resolveObject, display => functions.get(display));
  if (sessionObjects) {
    atCrossings.clear();
    crossingLines.clear();
  }
  const propertyRecords = new Map<string, Parsed[]>();
  const propertyFailure = (record: Parsed): void => {
    if (!record.fields.has('error')) {
      return;
    }
    const error = value(record.fields.get('error')!);
    if (!error.entries().length) {
      throw new Error('The recorded property call fails');
    }
    throw hostFailure(error);
  };
  for (const line of lines) {
    if (!line.startsWith('prop ')) {
      continue;
    }
    const record = parseRecord(line);
    const key = `${record.fields.get('object')}:${record.fields.get('name')}:${record.fields.get('op')}`;
    propertyRecords.set(key, [...(propertyRecords.get(key) ?? []), record]);
  }
  // Each collection's members, from case.toml, by receiver; a collection
  // call answers from its record when the Trace has one, as `Get` does.
  // Members stay display text, so a restored Group resolves its own handles.
  const members = new Map<string, { name: string; object: string }[]>();
  const collectionCall = (
    o: HostObject<null>,
    op: 'count' | 'at' | 'find',
    selector: Value | null,
    live: (list: { name: string; object: string }[]) => Value,
  ): Value => {
    const key = `${o.value}:elements:${op}`;
    crossing(key);
    const record = propertyRecords.get(key)?.shift();
    if (record) {
      const recorded = record.fields.get('selector');
      if (recorded !== (selector ? traceValue(selector) : undefined)) {
        throw new Error(
          `The recorded collection call has selector ${recorded ?? 'none'}`,
        );
      }
      propertyFailure(record);
      return record.fields.has('value')
        ? value(record.fields.get('value')!)
        : nothing;
    }
    return live(members.get(`${o.kind.name} ${o.id}`) ?? []);
  };
  const kinds = new Map<string, ObjectKind<null>>(
    (setup.objectKinds ?? []).map(k => [
      k.name,
      core.defineObjectKind<null>({
        name: k.name,
        ...(k.parentKinds ? { parentKinds: k.parentKinds } : {}),
        ...(k.elements
          ? {
              elements: {
                shape: shapeOf(k.elements.shape),
                countCost: k.elements.countCost,
                atCost: k.elements.atCost,
                findCost: k.elements.findCost,
                count: (o: HostObject<null>) =>
                  collectionCall(o, 'count', null, list => num(list.length)),
                at: (o: HostObject<null>, index: number) =>
                  collectionCall(o, 'at', num(index), list => {
                    const m = list[index > 0 ? index - 1 : list.length + index];
                    return m ? value(m.object) : nothing;
                  }),
                find: (o: HostObject<null>, name: string) =>
                  collectionCall(o, 'find', text(name), list => {
                    const m = list.find(m => m.name === name);
                    return m ? value(m.object) : nothing;
                  }),
              },
            }
          : {}),
        props: Object.fromEntries(
          (k.props ?? []).map(p => [
            p.name,
            {
              ...(p.shape === undefined ? {} : { shape: shapeOf(p.shape) }),
              ...(p.getCost ? { getCost: p.getCost } : {}),
              ...(p.setCost ? { setCost: p.setCost } : {}),
              get: (o: HostObject<null>) => {
                crossing(`${o.value}:${p.name}:get`);
                const record = propertyRecords
                  .get(`${o.value}:${p.name}:get`)
                  ?.shift();
                if (record) {
                  propertyFailure(record);
                }
                if (record) {
                  return record.fields.has('value')
                    ? value(record.fields.get('value')!)
                    : nothing;
                }
                return (
                  props.get(`${o.kind.name} ${o.id}`)?.get(p.name) ?? nothing
                );
              },
              ...(p.readOnly
                ? {}
                : {
                    set: (o: HostObject<null>, v: Value) => {
                      const record = propertyRecords
                        .get(`${o.value}:${p.name}:set`)
                        ?.shift();
                      try {
                        if (record) {
                          propertyFailure(record);
                        }
                        props.get(`${o.kind.name} ${o.id}`)!.set(p.name, v);
                      } finally {
                        crossing(`${o.value}:${p.name}:set`);
                      }
                    },
                  }),
            },
          ]),
        ),
      }),
    ]),
  );
  // A `peer` case's Peers take the Core's own kind (chapter 11, Stubs).
  if (setup.standard?.some(s => s.capability === 'peer')) {
    if (kinds.has(PEER_KIND)) {
      throw new Error('The Core defines the Object Kind peer');
    }
    kinds.set(PEER_KIND, peerKind as ObjectKind<null>);
  }
  const messageOf = (r: Parsed) => ({
    name: r.fields.get('message')!,
    args: r.fields.has('args') ? valuesOf(value(r.fields.get('args')!)) : [],
    limits: r.fields.has('limits')
      ? Object.fromEntries(
          value(r.fields.get('limits')!)
            .entries()
            .map(([k, v]) => [k, Number(v.asDecimal()!.toString())]),
        )
      : undefined,
  });
  const stubs = new Stubs();
  const recordedCalls = new Map<string, Parsed[]>();
  const acknowledged = new Set<string>();
  const recordedEffects = new Map<string, EffectResult[]>();
  for (const line of lines) {
    if (line.startsWith('call ')) {
      const r = parseRecord(line);
      recordedCalls.set(r.ids[0]!, [
        ...(recordedCalls.get(r.ids[0]!) ?? []),
        r,
      ]);
    } else if (line.startsWith('scope ')) {
      const r = parseRecord(line);
      if (['opened', 'closed'].includes(r.fields.get('action')!)) {
        acknowledged.add(r.ids[0]!);
      }
    } else if (line.startsWith('effect ')) {
      const r = parseRecord(line);
      const key = `${r.ids[0]}.${r.fields.get('grant')}.${r.fields.get('phase')}`;
      recordedEffects.set(key, [
        ...(recordedEffects.get(key) ?? []),
        { status: r.fields.get('status') as EffectResult['status'] },
      ]);
    }
  }
  let malformed: Error | undefined;
  const lifecycle = (
    context: SegmentContext<unknown>,
    phase: 'begin' | 'commit' | 'rollback',
  ): EffectResult => {
    const grant = `${context.scriptName}.${context.grantName}`;
    const recorded = recordedEffects
      .get(`${context.segmentId}.${context.grantName}.${phase}`)
      ?.shift();
    const result = stubs.takeEffect(grant, phase) ?? recorded;
    if (!result) {
      malformed = new Error(`No lifecycle Stub for ${grant} phase=${phase}`);
      throw malformed;
    }
    crossing(`${context.segmentId}.${context.grantName}.${phase}`);
    return result;
  };
  const recordedCall = (call: Call<unknown>): Stub | undefined => {
    const r = recordedCalls.get(call.id)?.shift();
    if (!r) {
      return undefined;
    }
    return {
      charge: Number(r.fields.get('charged') ?? 0),
      ...(r.fields.has('charge-refused') ? { refused: true } : {}),
      ...(r.fields.has('result')
        ? { value: value(r.fields.get('result')!) }
        : {}),
      ...(r.fields.has('error')
        ? acknowledged.has(call.id)
          ? { malformed: true }
          : { error: value(r.fields.get('error')!) }
        : {}),
    };
  };
  // Grants given one `coordinator` name share its Segment Coordinator, and a
  // Grant with none gets its own. A mapping sees only the binding, so the
  // runner names the coordinator while it creates each Grant.
  const coordinators = new Map<string, SegmentCoordinator>();
  let granting: string | undefined;
  const coordinator = (): SegmentCoordinator => {
    const named =
      granting === undefined ? undefined : coordinators.get(granting);
    if (named) {
      return named;
    }
    const made: SegmentCoordinator = {
      begin: context => lifecycle(context, 'begin'),
      commit: context => lifecycle(context, 'commit'),
      rollback: context => lifecycle(context, 'rollback'),
    };
    if (granting !== undefined) {
      coordinators.set(granting, made);
    }
    return made;
  };
  // Each suspending call in flight, which `answer` and `fail` lines settle.
  const calls = new Map<string, Call<unknown>>();
  const capabilities = capabilitiesOf(
    setup,
    stubs,
    calls,
    crossing,
    receive,
    recordedCall,
    lifecycle,
    coordinator,
    key => {
      // An object case.toml says an Operation makes, made with its parent
      // the first time that Operation is called (ADR 0152).
      for (const o of setup.objects ?? []) {
        if (o.madeBy !== key || made.has(`${o.kind} ${o.id}`)) {
          continue;
        }
        const ref = o.parent ? value(o.parent).asObjectRef() : undefined;
        const parent = ref ? made.get(`${ref.kind} ${ref.id}`) : undefined;
        if (o.parent && !parent) {
          throw new Error(`Unknown parent ${o.parent}`);
        }
        const handle = group.object(kinds.get(o.kind)!, o.id, null, {
          parent,
        });
        made.set(`${o.kind} ${o.id}`, handle);
        madeProps(o);
      }
    },
    callers,
  );
  const port = sessionObjects?.port();
  const built = buildSetupGroup(setup, capabilities, {
    core,
    name: 'case',
    session: port,
    trace: writeTrace,
    readSource,
    resolveObject,
    withCoordinator: (name, make) => {
      granting = name;
      try {
        return make();
      } finally {
        granting = undefined;
      }
    },
  });
  group = built.group;
  if (sessionObjects) {
    sessionObjects.attach(group, port!);
  }
  const sessionBindings = sessionObjects?.preload();
  configureDebug?.(group);
  for (const o of setup.objects ?? []) {
    const kind = kinds.get(o.kind);
    if (!kind) {
      throw new Error(`case.toml has no Object Kind ${o.kind}`);
    }
    if (o.parent && !o.madeBy) {
      throw new Error(`${o.kind} ${o.id} has a parent but no madeBy`);
    }
    if (o.madeBy) {
      continue;
    }
    const handle = group.object(kind, o.id, null);
    made.set(`${o.kind} ${o.id}`, handle);
  }
  for (const o of setup.objects ?? []) {
    if (!o.elements) {
      continue;
    }
    if (!kinds.get(o.kind)!.elements) {
      throw new Error(`Object Kind ${o.kind} has no collection`);
    }
    const names = new Set<string>();
    members.set(
      `${o.kind} ${o.id}`,
      o.elements.map(m => {
        if (names.has(m.name)) {
          throw new Error(`Duplicate collection member name ${m.name}`);
        }
        names.add(m.name);
        const member = value(m.object);
        const state =
          member.kind === 'object'
            ? made.get(
                `${member.asObjectRef()!.kind} ${member.asObjectRef()!.id}`,
              )
            : undefined;
        if (!state) {
          throw new Error(`Unknown collection member ${m.object}`);
        }
        return { name: m.name, object: m.object };
      }),
    );
  }
  for (const o of setup.objects ?? []) {
    if (!o.madeBy) {
      madeProps(o);
    }
  }
  for (const o of sessionObjects?.traceObjects() ?? []) {
    made.set(`${o.kind.name} ${o.id}`, o);
  }
  const { declarations, libraries: compiled, grants: bound } = built;
  // A mailbox refusal is written before the accepted inputs still waiting
  // for the Pump. Replay those first so the same depth check can refuse it.
  const order: number[] = [];
  let refused: number[] = [];
  for (const [index, line] of lines.entries()) {
    let following = index + 1;
    while (
      following < lines.length &&
      (!lines[following] || lines[following]!.startsWith('#'))
    ) {
      following++;
    }
    const next = lines[following];
    if (line.startsWith('> ') && next === 'refused code="mailbox full"') {
      refused.push(index);
      continue;
    }
    if (line.startsWith('> pump ')) {
      order.push(...refused);
      refused = [];
    }
    order.push(index);
  }
  order.push(...refused);
  let registered = new Map<string, Library>();
  const saved = new Map<string, Uint8Array>();
  const cancellations = new Map<string, AbortController>();
  const applyInput = function* (
    r: Parsed,
    index: number,
    hostInputIndex: number,
  ): Generator<ReplayEvent, void, string | undefined> {
    const line = lines[index]!;
    try {
      switch (r.name) {
        case 'load': {
          try {
            built.load(group, r.ids[0]!, sessionBindings);
          } catch (error) {
            if (error instanceof MissingCapabilityError) {
              throw new DeferredCaseError(error.message);
            }
            throw error;
          }
          break;
        }
        case 'add-library': {
          const l = compiled.get(r.ids[0] ?? '');
          if (!l) {
            throw new Error(`case.toml has no Library ${r.ids[0]}`);
          }
          if (l instanceof LoadError) {
            throw l;
          }
          group.addLibrary(l);
          registered.set(l.name, l);
          break;
        }
        case 'batch-reload':
          // Only successful publications reach the Trace. A refusal here
          // is a replay failure, never a recorded Host error.
          try {
            replayBatchReload(group, r, index);
          } catch (error) {
            if (error instanceof HostError || error instanceof LoadError) {
              throw new Error('Batch Reload replay refused', { cause: error });
            }
            throw error;
          }
          break;
        case 'reload':
          group
            .script(r.ids[0]!)!
            .reload(
              readDisplayText(r.fields.get('source')!),
              r.fields.get('carry') === 'yes'
                ? 'carry variables'
                : 'reset variables',
              { keepMailbox: r.fields.get('mailbox') === 'keep' },
            );
          break;
        case 'extend':
          group
            .script(r.ids[0]!)!
            .extend(readDisplayText(r.fields.get('source')!));
          break;
        case 'replace-library': {
          const name = r.ids[0]!;
          const previous = registered.get(name)!;
          const library = core.compileLibrary(
            {
              name,
              version: previous.version,
              source: readDisplayText(r.fields.get('source')!),
            },
            [...registered.values()],
            declarations,
          );
          group.replaceLibrary(
            library,
            r.fields.get('carry') === 'yes'
              ? 'carry variables'
              : 'reset variables',
            { keepMailbox: r.fields.get('mailbox') === 'keep' },
          );
          registered = core.replacementLibraries(registered, library);
          break;
        }
        case 'cancel-causal-work':
          group.cancelCausalWork(
            valuesOf(value(r.fields.get('ids')!)).map(v => v.asText()!),
          );
          break;
        case 'set-parent': {
          const parent = r.fields.get('parent');
          group.setParent(
            value(r.fields.get('object')!).asObject()!,
            parent ? value(parent).asObject() : undefined,
          );
          break;
        }
        case 'block-target':
        case 'hold-target':
        case 'release-target':
        case 'cancel-target':
        case 'retire-target': {
          if (r.fields.has('blocked')) {
            break;
          }
          const object = value(r.fields.get('object')!).asObject()!;
          const action =
            r.name === 'block-target'
              ? r.fields.get('action')
              : r.name.split('-')[0];
          if (action === 'hold') {
            group.holdTarget(object);
          } else if (action === 'release') {
            group.releaseTarget(object);
          } else if (action === 'retire') {
            group.retireTarget(object);
          } else {
            group.cancelTarget(object);
          }
          break;
        }
        case 'dispose':
          group.dispose(value(r.fields.get('object')!).asObject()!);
          break;
        case 'call-value': {
          const m = messageOf(r);
          const controller = new AbortController();
          const call = group.call(value(r.fields.get('fn')!), m.args, {
            limits: m.limits,
            signal: controller.signal,
          });
          cancellations.set(call.id, controller);
          break;
        }
        case 'deliver':
        case 'request':
        case 'decide': {
          const named = r.fields.get('to') ?? '';
          // A Delivery to a Host Object routes to its nearest Owning Script.
          const object = named.startsWith('<object ')
            ? value(named).asObject()!
            : null;
          const to = object ? null : group.script(named);
          if (!object && !to) {
            throw new DeferredCaseError(`a Delivery to ${named}`);
          }
          const message = messageOf(r);
          const controller = new AbortController();
          const options = { signal: controller.signal };
          const caller = r.fields.has('caller')
            ? value(r.fields.get('caller')!)
            : undefined;
          if (caller && r.name === 'decide') {
            throw new Error('A Decision is never a Remote Send');
          }
          const vouch = (id: string) => {
            if (caller) {
              callers.set(id, caller);
            }
          };
          if (object) {
            if (r.name === 'deliver') {
              vouch(group.deliver(object, message));
            } else if (r.name === 'decide') {
              const decision = group.decide(object, message, options);
              cancellations.set(decision.id, controller);
            } else {
              const request = group.request(object, message, options);
              vouch(request.id);
              cancellations.set(request.id, controller);
            }
          } else if (r.name === 'deliver') {
            vouch(to!.deliver(message));
          } else if (r.name === 'decide') {
            const decision = to!.decide(message, options);
            cancellations.set(decision.id, controller);
          } else {
            const request = to!.request(message, options);
            vouch(request.id);
            cancellations.set(request.id, controller);
          }
          break;
        }
        case 'decide-broadcast': {
          const controller = new AbortController();
          const decision = group.decideBroadcast(messageOf(r), {
            signal: controller.signal,
          });
          cancellations.set(decision.id, controller);
          break;
        }
        case 'broadcast':
          group.broadcast(messageOf(r));
          break;
        case 'cancel-delivery': {
          const controller = cancellations.get(r.ids[0]!);
          if (!controller) {
            throw new Error(
              'Delivery cancellation requires a Request, Decision or Host call context',
            );
          }
          controller.abort();
          break;
        }
        case 'cancel-run':
        case 'rewind-run':
          landRunInput(group, r);
          break;
        case 'stop':
          group
            .script(r.ids[0]!)!
            .stop(value(r.fields.get('reason')!).asText()!);
          break;
        case 'revoke':
          group.script(r.ids[0]!)!.revoke(r.fields.get('grant')!);
          break;
        case 'save': {
          sessionObjects?.saved(r.ids[0]!);
          const bytes = group.save();
          saved.set(parseRecord(trace.at(-1)!).ids[0]!, bytes);
          break;
        }
        case 'restore': {
          const from = r.fields.get('from') ?? [...saved.keys()].at(-1)!;
          const ids = (field: string) =>
            (r.fields.get(field) ?? '[]')
              .slice(1, -1)
              .split(', ')
              .filter(Boolean);
          const unbound = new Set(ids('unbound'));
          const withheld = new Set(ids('withheld'));
          const disposed = r.fields.has('disposed')
            ? valuesOf(value(r.fields.get('disposed')!)).map(v => v.toString())
            : [];
          const restorePort = sessionObjects?.port();
          const restored = core.restore(saved.get(from)!, {
            name: 'case',
            ...musicalClockOf(capabilities),
            session: restorePort,
            trace: writeTrace,
            libraries: [...registered.values()].filter(
              l => !withheld.has(l.name),
            ),
            grants: (script, name) =>
              unbound.has(`${script}.${name}`)
                ? undefined
                : bound.get(script)?.[name],
            resolve: (kind, id) => {
              if (sessionObjects) {
                return sessionObjects.resolve(kind, id);
              }
              const handle = made.get(`${kind} ${id}`);
              return !handle || disposed.includes(handle.value.toString())
                ? undefined
                : { native: handle.native };
            },
            onMismatch:
              r.fields.get('mismatch') === 'variables-only'
                ? 'variables only'
                : r.fields.get('mismatch') === 'reload-changed'
                  ? 'reload changed'
                  : 'reject',
            keepMailbox: r.fields.get('mailbox') === 'keep',
          });
          if (restoreBetweenPumps) {
            // A restore rewinds the visible Save counter as well as the Core's
            // counter, which may include hidden successful or refused attempts.
            visibleSaves = Number(from.slice(1));
          }
          group = restored.group;
          sessionObjects?.restored(r.fields.get('from'));
          if (sessionObjects) {
            sessionObjects.attach(group, restorePort!);
          }
          sessionObjects?.reports(restored.result.reports);
          configureDebug?.(group);
          registered = new Map(
            [...registered].filter(([name]) => !withheld.has(name)),
          );
          for (const [key, handle] of made) {
            made.set(key, group.objectById(handle.kind.name, handle.id)!);
          }
          break;
        }
        case 'settle': {
          const id = r.ids[0]!;
          const how = r.fields.get('how');
          const error =
            how === 'fail' ? value(r.fields.get('error')!) : nothing;
          const call = group.settle(
            id,
            how === 'answer'
              ? { answer: value(r.fields.get('value')!) }
              : how === 'fail'
                ? {
                    fail: new ScriptError(
                      error.get('code').asText()!,
                      error.get('message').asText() ?? '',
                      map(
                        error
                          .entries()
                          .filter(
                            ([key]) => key !== 'code' && key !== 'message',
                          ),
                      ),
                    ),
                  }
                : how === 'adopt'
                  ? { adopt: true }
                  : { reissue: true },
          );
          if (call) {
            calls.set(id, call);
          }
          break;
        }
        case 'pump': {
          const landings: {
            input: Parsed;
            inputIndex: number;
            line: number;
            run: string;
          }[] = [];
          // Debugger Choices land at their Runs' Recovery Pauses (ADR 0196).
          const choices: RecordedDebugChoice[] = [];
          let inputIndex = lines
            .slice(0, index + 1)
            .filter(l => l.startsWith('> ')).length;
          for (
            let j = index + 1;
            j < lines.length && !lines[j]!.startsWith('pumped ');
            j++
          ) {
            const line = lines[j]!;
            if (!line.startsWith('> ')) {
              continue;
            }
            const input = parseRecord(line);
            if (input.name === 'debug-choice') {
              const pause = Number(input.fields.get('pause'));
              const name = input.fields.get('name');
              if (
                !Number.isSafeInteger(pause) ||
                pause < 1 ||
                (input.fields.get('unwind') === 'yes') === (name !== undefined)
              ) {
                throw new Error(`Malformed debug-choice: ${line}`);
              }
              choices.push({
                run: input.ids[0]!,
                pause,
                hostInputIndex: inputIndex,
                choice:
                  name === undefined
                    ? { unwind: true }
                    : {
                        name: value(name).asText()!,
                        args: input.fields.has('args')
                          ? valuesOf(value(input.fields.get('args')!))
                          : [],
                      },
              });
              landedLines.add(j);
            }
            if (
              (input.name === 'stop' ||
                input.name === 'cancel-run' ||
                input.name === 'rewind-run') &&
              input.fields.has('pc')
            ) {
              const segment = lines
                .slice(j + 1)
                .find(l => l.startsWith('seg '));
              if (!segment) {
                throw new Error('Early Host Input has no executing Segment');
              }
              landings.push({
                line: j,
                input,
                inputIndex,
                run: parseRecord(segment).ids[0]!,
              });
            }
            inputIndex++;
          }
          const armLanding = () => {
            const next = landings[0];
            if (next) {
              group.debug().landAt(next.inputIndex, {
                pc: Number(next.input.fields.get('pc')),
                run: next.run,
              });
            }
          };
          armLanding();
          if (debugChoice) {
            group.debug().replayChoices(choices);
          }
          let pumped = group.pump(parseInstant(r.fields.get('clock')!), {
            fuelSlice: r.fields.has('fuel-slice')
              ? Number(r.fields.get('fuel-slice'))
              : 0,
            fuelCap: r.fields.has('fuel-cap')
              ? Number(r.fields.get('fuel-cap'))
              : 0,
          });
          while (group.debug().isPaused) {
            const action = yield {
              state: 'paused',
              hostInputIndex,
              group,
              pause: group.debug().current!,
            };
            if (
              group.debug().current?.reason === 'replay' &&
              !group.debug().current?.recovery
            ) {
              const landing = landings.shift()!;
              const input = landing.input;
              if (input.name === 'stop') {
                group
                  .script(input.ids[0]!)!
                  .stop(value(input.fields.get('reason')!).asText()!);
              } else {
                landRunInput(group, input);
              }
              landedLines.add(landing.line);
              armLanding();
            }
            if (
              action !== undefined &&
              !['resume', 'step', 'stepOver', 'stepOut'].includes(action)
            ) {
              throw new Error('Expected a replay debugger action');
            }
            pumped = group.debug()[(action ?? 'resume') as ReplayAction]()!;
          }
          if (landings.length) {
            throw new Error(
              'Early Host Input did not reach its replay instruction',
            );
          }
          if (debugChoice) {
            const left = group.debug().unappliedChoiceCount;
            group.debug().replayChoices(null);
            if (left) {
              throw new Error(
                'A debug-choice did not reach its Recovery Pause',
              );
            }
          }
          if (malformed) {
            throw malformed;
          }
          sessionObjects?.reports(pumped.reports);
          yield { state: 'pumped', hostInputIndex, group, result: pumped };
          // Inputs made synchronously inside a Host callback cannot suspend that
          // callback. Expose their completed, safe Pump boundary for seeking.
          for (
            let j = index + 1;
            j < lines.length && !lines[j]!.startsWith('pumped ');
            j++
          ) {
            if (crossingLines.has(j)) {
              yield {
                state: 'input',
                applied: true,
                hostInputIndex: lines
                  .slice(0, j)
                  .filter(l => l.startsWith('> ')).length,
                group,
              };
            }
          }
          for (const report of pumped.reports) {
            if (report.kind === 'run end') {
              if (report.result) {
                receive(report.result);
              }
              if (report.error) {
                receive(report.error.data);
              }
            }
          }
          if (
            restoreBetweenPumps &&
            !sessionObjects?.crossesHandles() &&
            lines.slice(index + 1).some(line => line.startsWith('> pump ')) &&
            // An explicit save/restore case already exercises this boundary;
            // hidden adoption must not become a visible queued settlement.
            !lines
              .slice(
                index + 1,
                lines.findIndex(
                  (line, j) => j > index && line.startsWith('> pump '),
                ),
              )
              .some(
                line =>
                  line.startsWith('> save ') || line.startsWith('> restore '),
              )
          ) {
            // A later input using a nonpending old Call or cancellation handle
            // belongs to the old Group; chapter 11 excludes these boundaries.
            const future = lines
              .slice(index + 1)
              .filter(
                line =>
                  line.startsWith('> answer ') ||
                  line.startsWith('> fail ') ||
                  line.startsWith('> cancel-delivery ') ||
                  line.startsWith('> call-value ') ||
                  (line.startsWith('> ') && line.includes('<function ')),
              );
            hidden = true;
            hiddenTrace.length = 0;
            let bytes: Uint8Array;
            const inspection = () =>
              JSON.stringify(group.inspect(), (_key, value) =>
                typeof value === 'bigint' ? String(value) : value,
              );
            const before = inspection();
            hiddenTrace.length = 0;
            try {
              bytes = group.save();
            } catch (error) {
              if (
                !(error instanceof HostError) ||
                error.code !== 'effects pending'
              ) {
                throw error;
              }
              if (
                hiddenTrace.length !== 2 ||
                !hiddenTrace[0]!.startsWith('> save ') ||
                hiddenTrace[1] !== 'refused code="effects pending"'
              ) {
                throw new Error('Refused Save changed execution');
              }
              if (inspection() !== before) {
                throw new Error('Refused Save changed Group state');
              }
              hidden = false;
              break;
            }
            // Keep any pending admissions flushed before this hidden Save.
            for (const line of hiddenTrace) {
              if (line.startsWith('> save ')) {
                break;
              }
              trace.push(line);
            }
            const retryPort = sessionObjects?.port();
            const restored = core.restore(bytes, {
              name: 'case',
              ...musicalClockOf(capabilities),
              session: retryPort,
              trace: writeTrace,
              libraries: [...registered.values()],
              grants: (script, name) => bound.get(script)?.[name],
              resolve: (kind, id) => ({
                native: made.get(`${kind} ${id}`)!.native,
              }),
              onMismatch: 'reject',
            });
            hidden = false;
            const pending = new Set(restored.result.pending.map(p => p.id));
            if (
              !future.some(
                line =>
                  line.startsWith('> cancel-delivery ') ||
                  line.startsWith('> call-value ') ||
                  line.includes('<function ') ||
                  !pending.has(parseRecord(line).ids[0]!),
              )
            ) {
              group = restored.group;
              if (sessionObjects) {
                sessionObjects.attach(group, retryPort!);
              }
              configureDebug?.(group);
              for (const [key, handle] of made) {
                made.set(key, group.objectById(handle.kind.name, handle.id)!);
              }
              for (const p of restored.result.pending) {
                calls.set(p.id, group.settle(p.id, { adopt: true })!);
                adopted.add(p.id);
              }
            }
          }
          break;
        }
        case 'counters':
          group.script(r.ids[0]!)!.counters();
          break;
        case 'vars': {
          const view = group.inspect();
          sessionObjects?.snapshot(view.scripts);
          for (const script of view.scripts) {
            for (const [, value] of script.vars) {
              receive(value);
            }
          }
          break;
        }
        case 'answer':
        case 'fail': {
          const call = calls.get(r.ids[0] ?? '');
          if (!call) {
            throw new DeferredCaseError('settling a call after a restore');
          }
          if (r.name === 'answer') {
            const fuel = Number(r.fields.get('fuel') ?? 0);
            call.answer(
              value(r.fields.get('value')!),
              fuel ? { fuel } : undefined,
            );
          } else {
            const error = value(r.fields.get('error')!);
            const entries = error.entries();
            call.fail(
              entries.length
                ? new ScriptError(
                    error.get('code').asText() ?? '',
                    error.get('message').asText() ?? '',
                    map(
                      entries.filter(([k]) => k !== 'code' && k !== 'message'),
                    ),
                  )
                : (new Error('not a Script error') as ScriptError),
            );
          }
          break;
        }
        case 'charge-request': {
          // Replayed through the retained Call, so the Core recomputes the
          // outcome; a line with no request id was refused at enqueue.
          const call = calls.get(r.ids[0] ?? '');
          if (!call) {
            throw new DeferredCaseError('a charge request after a restore');
          }
          const amount = value(r.fields.get('fuel')!);
          const fuel =
            amount.kind === 'number' ? Number(amount.toString()) : Number.NaN;
          const expected = r.ids[1];
          try {
            const request = call.requestCharge(fuel);
            if (request.id !== expected) {
              throw new Error(
                `Charge request ${request.id} was recorded as ${expected ?? 'refused'}`,
              );
            }
          } catch (error) {
            if (!(error instanceof HostError) || expected !== undefined) {
              throw error;
            }
          }
          break;
        }
        case 'stub': {
          // The runner's, written where the case has it; the Core never sees it.
          const op = r.ids[0]!;
          if (
            op === 'clock.now' &&
            setup.standard?.some(s => s.capability === 'clock')
          ) {
            throw new Error('clock.now uses the Pump Clock, not a Stub');
          }
          if (
            op === 'peer.caller' &&
            setup.standard?.some(s => s.capability === 'peer')
          ) {
            throw new Error("peer.caller gives the line's caller, not a Stub");
          }
          const refused = r.fields.has('charge-refused');
          if (refused && (r.fields.has('value') || r.fields.has('error'))) {
            throw new Error('A refusing Stub has neither value nor error');
          }
          stubs.add(op, {
            charge: Number(r.fields.get('charge') ?? 0),
            ...(refused ? { refused } : {}),
            ...(r.fields.has('value') ? stubValue(r.fields.get('value')!) : {}),
            ...(r.fields.has('error')
              ? { error: value(r.fields.get('error')!) }
              : {}),
          });
          trace.push(line);
          break;
        }
        case 'stub-effect': {
          const phase = r.fields.get('phase')!;
          const status = r.fields.get('status')!;
          if (
            !['begin', 'commit', 'rollback'].includes(phase) ||
            !['ok', 'failed', 'unknown'].includes(status)
          ) {
            throw new Error('Invalid lifecycle Stub');
          }
          stubs.addEffect(r.ids[0]!, phase, {
            status: status as EffectResult['status'],
          });
          trace.push(line);
          break;
        }
        default:
          throw new DeferredCaseError(`the Host Input ${r.name}`);
      }
    } catch (error) {
      if (hidden) {
        throw error;
      }
      if (
        error instanceof LoadError ||
        (error instanceof Error && error.name === 'MailboxFull') ||
        error instanceof HostError
      ) {
        return;
      }
      if (error instanceof NotImplementedError) {
        throw new DeferredCaseError(error.message);
      }
      throw error;
    }
    if (malformed) {
      throw malformed;
    }
  };
  for (let cursor = 0; ; cursor++) {
    if (cursor === order.length) {
      if (!incremental) {
        break;
      }
      const input = yield {
        state: 'ready',
        group,
        callIds: [...calls.keys()],
        saveIds: [...saved.keys()],
      };
      if (input === undefined) {
        break;
      }
      if (!input.startsWith('> ')) {
        throw new Error('Expected a concrete Host Input');
      }
      refuseDebugChoice(input);
      order.push(lines.length);
      lines = [...lines, input];
    }
    const index = order[cursor]!;
    const line = lines[index]!;
    if (crossingLines.has(index) || landedLines.has(index)) {
      continue;
    }
    if (!line.startsWith('> ')) {
      continue;
    }
    const r = parseRecord(line);
    if (sessionObjects?.traceInput(r.name, r.ids)) {
      continue;
    }
    for (const o of sessionObjects?.traceObjects() ?? []) {
      made.set(`${o.kind.name} ${o.id}`, o);
    }
    const hostInputIndex = lines
      .slice(0, index)
      .filter(l => l.startsWith('> ')).length;
    yield { state: 'input', hostInputIndex, group };
    yield* applyInput(r, index, hostInputIndex);
  }
  sessionObjects?.finish();
  return trace;
};

type ReplayReady = {
  callIds: string[];
  group: TsGroup;
  saveIds: string[];
  state: 'ready';
};

/** Replay a fixed Trace, including recorded Host crossings and debugger landings. */
export const replayTrace = function* (
  readSource: (file: string) => string,
  setup: Setup,
  lines: readonly string[],
  options: {
    configureDebug?: (group: TsGroup) => void;
    core?: CaseCore;
    /**
     * The TS debugger's replay applies each `debug-choice` at its Recovery
     * Pause; without this, a Trace holding one is refused (ADR 0196). It
     * needs `configureDebug`.
     */
    debugChoice?: boolean;
    restoreBetweenPumps?: boolean;
    trace?: string[];
  } = {},
): Generator<ReplayEvent, string[], ReplayAction | undefined> {
  const driver = driveReplay(readSource, setup, lines, options);
  let next = driver.next();
  while (!next.done) {
    if (next.value.state === 'ready') {
      throw new Error('Unexpected incremental replay boundary');
    }
    next = driver.next(yield next.value);
  }
  return next.value;
};

/** Non-normative incremental Host for generated cases. No hidden Inspect calls. */
export const createReplayHost = (
  readSource: (file: string) => string,
  setup: Setup,
) => {
  const trace: string[] = [];
  const driver = driveReplay(readSource, setup, [], {
    incremental: true,
    trace,
  });
  let ready = driver.next().value as ReplayReady;
  return {
    trace,
    get group() {
      return ready.group;
    },
    get callIds(): readonly string[] {
      return ready.callIds;
    },
    get saveIds(): readonly string[] {
      return ready.saveIds;
    },
    apply(input: string): PumpResult | undefined {
      let pumped: PumpResult | undefined;
      let next = driver.next(input);
      while (!next.done && next.value.state !== 'ready') {
        if (next.value.state === 'pumped') {
          pumped = next.value.result;
        }
        if (next.value.state === 'paused') {
          throw new Error('Incremental Host cannot pause for debugging');
        }
        next = driver.next();
      }
      if (next.done) {
        throw new Error('Incremental replay Host has ended');
      }
      ready = next.value as ReplayReady;
      return pumped;
    },
  };
};

export type ReplayAction = 'resume' | 'step' | 'stepOver' | 'stepOut';
export type ReplayEvent = { group: TsGroup; hostInputIndex: number } & (
  | { applied?: boolean; state: 'input' }
  | { pause: DebugPause; state: 'paused' }
  | { result: PumpResult; state: 'pumped' }
);
