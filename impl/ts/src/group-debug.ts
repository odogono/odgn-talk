// Debug controller factory, snapshot view, and stopped-Run `evaluate()` for
// `TsGroup`. TS tooling only, outside the embedding interface and Trace parity.
import {
  DebugController,
  statementStarts,
  type DebugEvaluation,
  type DebugPause,
  type DebugSnapshot,
  type DebugSource,
  type RepeatedEffect,
} from './debug';
import { LoadError } from './errors';
import type { Inspection, PumpResult, Running, ScriptState } from './group';
import { codeOf, type Library, type prepare } from './library';
import {
  deliver as dispatch,
  type Code,
  type Limits,
  type Run,
  type RunHost,
  type Script as Loaded,
} from './machine';
import { ScriptError as OpScriptError } from './operations';
import { nothing, text, type Value } from './values';

/** Narrow internal host seam `TsGroup` supplies to its debug controller. */
export type GroupDebugHost = {
  clearPump(): void;
  controller(): DebugController | null;
  extension(
    s: ScriptState,
    source: string,
  ): {
    extendedIdentity: string;
    links: ReadonlyMap<string, Code>;
    name: string;
    p: ReturnType<typeof prepare>;
  };
  findRun(s: ScriptState, pred: (r: Running) => boolean): Running | undefined;
  hostFor(s: ScriptState, run: Run, delivery: string | null): RunHost;
  inspection(): Inspection;
  readonly libraryMap: ReadonlyMap<string, Library>;
  loadPrepared(
    name: string,
    p: ReturnType<typeof prepare>,
    limits: Limits,
    existing: {
      home: Loaded;
      identity: string;
      links: ReadonlyMap<string, Code>;
    },
    traced: boolean,
  ): Loaded;
  pump(): Generator<DebugPause, PumpResult> | null;
  readonly scripts: readonly ScriptState[];
  writeInput(line: string): void;
};

/** Fuel an evaluation may spend before it fails. */
const EVALUATION_FUEL = 1_000_000;

export const createDebugController = (host: GroupDebugHost): DebugController =>
  new DebugController(
    () => debugSnapshot(host),
    () => advanceDebugPump(host, host.pump()!),
    () => {
      const sources: DebugSource[] = [];
      const seen = new Set<Code>();
      const visit = (code: Code, script?: string) => {
        if (seen.has(code)) {
          return;
        }
        seen.add(code);
        sources.push({
          unit: structuredClone(code.unit),
          ...(script ? { script } : {}),
          statements: code.unit.code.flatMap((instruction, pc) =>
            statementStarts.has(instruction) ? [pc] : [],
          ),
        });
        for (const library of code.libraries.values()) {
          visit(library);
        }
      };
      for (const s of host.scripts) {
        for (const code of s.loaded.units) {
          visit(code, s.name);
        }
      }
      for (const library of host.libraryMap.values()) {
        visit(codeOf(library));
      }
      return sources;
    },
    (body, frame, readOnly) => debugEvaluate(host, body, frame, readOnly),
    line => host.writeInput(line),
  );

// The Debug Controller's `evaluate`: a body run as an unapplied extension
// of the paused Run's Script, its frame's named locals passed as
// parameters, with nothing written to the Trace or the queues.
const debugEvaluate = (
  host: GroupDebugHost,
  body: string,
  frameIndex: number | undefined,
  readOnly = false,
): DebugEvaluation => {
  const pause = host.controller()!.current!;
  const s = host.scripts.find(x => x.name === pause.script)!;
  const paused = host.findRun(s, r => r.id === pause.run)!.run;
  const frames = paused.debugFrames();
  const view = frames[frameIndex ?? frames.length - 1];
  if (!view) {
    return { error: `There is no frame ${frameIndex}` };
  }
  const valueOf = (name: string) => {
    const j = view.frame.body.locals.indexOf(name);
    return j < 0 ? nothing : (view.frame.locals[j] ?? nothing);
  };
  // Named locals only: lowering's own slots aren't names a body can write.
  const locals = view.frame.body.locals.flatMap(name =>
    /^[A-Z_a-z]\w*$/.test(name) && name !== 'it'
      ? [[name, valueOf(name)] as const]
      : [],
  );
  let n = 1;
  while (body.includes(`debugEvaluation${n}`)) {
    n++;
  }
  const handler = `debugEvaluation${n}`;
  const names = locals.map(([name]) => name);
  // `it` can't be a parameter, so the body has its own.
  const source = `on ${[handler, names.join(', ')].filter(Boolean).join(' ')}\n${body}\nend ${handler}`;
  let loaded: Loaded;
  try {
    const prepared = host.extension(s, source);
    // Its diagnostics are the caller's, never the Trace's.
    loaded = host.loadPrepared(
      prepared.name,
      prepared.p,
      s.limits,
      {
        home: s.loaded,
        links: prepared.links,
        identity: prepared.extendedIdentity,
      },
      false,
    );
  } catch (error) {
    if (error instanceof LoadError) {
      const d = error.diagnostics[0];
      return d
        ? { error: d.message, line: Math.max(1, d.line - 1) }
        : { error: error.message };
    }
    throw error;
  }
  const run = dispatch(
    loaded,
    handler,
    locals.map(([, value]) => value),
    { fuelPerRun: EVALUATION_FUEL },
  );
  run.id = `${pause.run}/evaluation`;
  run.host = evaluationHost(host, s, run);
  const given = locals.map(([, value]) => value);
  while (!run.done) {
    if (run.suspended) {
      return { error: "A Run stopped at a Breakpoint can't wait" };
    }
    run.step();
    // The evaluation's own frame holds the locals as it was given them.
    const own = run.debugFrames()[0]?.frame;
    const changed =
      own?.handler === handler
        ? names.findIndex(
            (name, j) => own.locals[own.body.locals.indexOf(name)] !== given[j],
          )
        : -1;
    if (changed >= 0) {
      return {
        error: `${names[changed]} is a local of the stopped Run, which can't be changed`,
      };
    }
  }
  // The extension has its own copy of the Script Variables, as one does
  // until attached; what the body wrote becomes the Script's, unless it may
  // write none, as a Debugger Choice's argument may not (ADR 0196).
  const written = loaded.variables
    .slice(0, s.loaded.variables.length)
    .findIndex((v, i) => v !== s.loaded.variables[i]);
  if (readOnly) {
    if (written >= 0) {
      return { error: "It writes a Script Variable, which an argument can't" };
    }
  } else {
    s.loaded.variables = loaded.variables.slice(0, s.loaded.variables.length);
  }
  const outcome = run.ended!;
  switch (outcome.kind) {
    case 'completed':
      return { value: outcome.result };
    case 'errored':
      return { error: outcome.error.toString() };
    case 'limit fault':
      return { error: `${outcome.limit} limit reached` };
    default:
      return { error: `The evaluation ended: ${outcome.kind}` };
  }
};

// What an evaluation's Host does instead of what would leave a trace.
const refuse = (what: string): never => {
  throw new OpScriptError('not while stopped', [['what', text(what)]]);
};

// A Host for an evaluation: it reads the Script's world, but refuses
// anything that would reach the Trace, a queue or the random stream.
const evaluationHost = (
  host: GroupDebugHost,
  s: ScriptState,
  run: Run,
): RunHost => {
  const base = host.hostFor(s, run, null);
  return {
    ...base,
    grants: new Map(),
    answer: () => refuse('an Operation call'),
    fail: () => refuse('an Operation call'),
    callValue: () => refuse('a call to another Script'),
    send: () => refuse('a send'),
    sendUp: () => refuse('a send'),
    drawRandom: () => refuse('a random draw'),
    disableGrant: () => refuse('an Operation call'),
    crossing: () => false,
    expose: () => {},
    issue: () => {},
  };
};

export const advanceDebugPump = (
  host: GroupDebugHost,
  pump: Generator<DebugPause, PumpResult>,
): PumpResult => {
  let next: IteratorResult<DebugPause, PumpResult>;
  try {
    next = pump.next();
  } catch (error) {
    host.clearPump();
    throw error;
  }
  if (next.done) {
    host.clearPump();
    return next.value;
  }
  host.controller()!.enter(next.value);
  // A provisional result only. The retained Pump has not written `pumped`.
  return { state: 'sliced', fuelUsed: 0, reports: [] };
};

/** A Run's calls and sends that a Rewind leaves done (ADR 0068). */
const repeatedEffects = (s: ScriptState, run: Run): RepeatedEffect[] =>
  run.records.flatMap((r): RepeatedEffect[] => {
    if (r.kind === 'send') {
      return [
        {
          kind: 'send',
          to: r.to,
          ...(r.message ? { message: r.message } : {}),
        },
      ];
    }
    if (r.kind !== 'call' || r.automatic) {
      return [];
    }
    const [grant, op] = r.op.split('.') as [string, string];
    const declared = s.grants.get(grant)?.capability.operations.get(op);
    return declared && 'segmentBound' in declared && declared.segmentBound
      ? []
      : [{ kind: 'call', id: r.id, op: r.op }];
  });

const debugSnapshot = (host: GroupDebugHost): DebugSnapshot => {
  const view = host.inspection();
  return {
    scripts: view.scripts.map((s, i) => ({
      ...s,
      runs: s.runs.map(view => {
        const run = host.findRun(host.scripts[i]!, r => r.id === view.id)!.run;
        return {
          ...view,
          fuel: run.fuel,
          rewindable: run.rewindable,
          repeated: run.rewindable
            ? repeatedEffects(host.scripts[i]!, run)
            : [],
          segment: Number(run.segmentId.split('.s')[1]),
          frames: run.debugFrames().map(({ frame, ...control }) => {
            const ins = frame.code.unit.code[frame.pc]!;
            return {
              ...control,
              unit: frame.code.name,
              handler: frame.handler,
              pc: frame.pc,
              line: ins.line,
              col: ins.col,
              locals: frame.body.locals.map(
                (name, j) =>
                  [name, frame.locals[j] ?? nothing] as [string, Value],
              ),
            };
          }),
        };
      }),
    })),
  };
};
