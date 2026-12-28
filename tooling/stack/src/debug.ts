import {
  formatInstant,
  list,
  type CarryOver,
  type CodeUnit,
  type TsGroup,
  type PumpOptions,
  type PumpResult,
} from '@northtalk/ts';
import {
  isReadable,
  sourceForm,
  type DebugController,
  type DebugEvaluation,
  type DebugInstruction,
  type DebugPause,
  type DebugSnapshot,
  type DebugSource,
  type RepeatedEffect,
} from '@northtalk/ts/debug';
import {
  replayTrace,
  same,
  type ReplayAction,
  type ReplayEvent,
  type Setup,
} from '@northtalk/ts/replay';
import {
  authoredLocalName,
  isSyntheticLocal,
  mapGeneratedPosition,
  transpileExpression,
  type CompactSourceMap,
} from '@northtalk/compact';
import { pausableClock } from './pausable-clock';
export type { Setup as ReplaySetup } from '@northtalk/ts/replay';

/**
 * Hides Compact synthetic temporaries (unless `includeSynthetic` is true) and
 * restores authored spellings for locals renamed from NorthTalk reserved words.
 */
export const filterCompactLocals = <T>(
  locals: readonly [string, T][],
  sourceMap: CompactSourceMap | undefined,
  includeSynthetic = false,
): [string, T][] => {
  if (!sourceMap) {
    return locals.map(([name, value]) => [name, value]);
  }
  const out: [string, T][] = [];
  for (const [name, value] of locals) {
    if (!includeSynthetic && isSyntheticLocal(sourceMap, name)) {
      continue;
    }
    out.push([authoredLocalName(sourceMap, name), value]);
  }
  return out;
};

export type SourceBreakpoint = {
  col?: number;
  /** One-based source positions, as in the Core source map. */
  line: number;
  run?: string;
  script?: string;
  unit: string;
};
export type ResolvedBreakpoint = SourceBreakpoint & {
  instruction?: DebugInstruction;
  verified: boolean;
};
/** A paused result is provisional: the retained Pump has not completed. */
export type DebugResult = PumpResult | { pause: DebugPause; state: 'paused' };
export type ReplayResult =
  | { pause: DebugPause; state: 'paused' }
  | { applied?: boolean; hostInputIndex: number; state: 'input' }
  | { state: 'ended' };

/** Recorded Host only: rewind constructs a fresh Group and never calls a live Host. */
export class ReplayDebugger {
  private driver!: Generator<ReplayEvent, string[], ReplayAction | undefined>;
  private event: ReplayEvent | null = null;
  private debug: LiveDebugger | null = null;
  private group: TsGroup | null = null;
  private loadedSources: DebugSource[] = [];
  private output: string[] = [];
  private breaks: SourceBreakpoint[] = [];
  private faults = { error: false, limitFault: false, recoveryPause: false };
  private scanning = false;
  private ended = false;
  private readonly lines: string[];
  private readonly setup: Setup;
  private readonly sources = new Map<string, string>();
  private inputIndex = 0;
  private completedReports: PumpResult['reports'] = [];
  readonly hostInputCount: number;

  constructor(
    setup: Setup,
    trace: string | readonly string[],
    readSource?: (file: string) => string,
  ) {
    this.setup = structuredClone(setup);
    this.lines = typeof trace === 'string' ? trace.split('\n') : [...trace];
    this.hostInputCount = this.lines.filter(l => l.startsWith('> ')).length;
    for (const s of [
      ...(this.setup.scripts ?? []),
      ...(this.setup.libraries ?? []),
    ]) {
      if (s.text === undefined) {
        if (!readSource) {
          throw new Error(`Missing source ${s.source}`);
        }
        s.text = readSource(s.source);
      }
      this.sources.set(s.source, s.text);
    }
    this.restart();
  }
  get trace(): string[] {
    return [...this.output];
  }
  get reports(): PumpResult['reports'] {
    return [...this.completedReports];
  }
  get hostInputIndex(): number {
    return this.inputIndex;
  }
  get isPaused(): boolean {
    return this.event?.state === 'paused';
  }
  get current(): DebugPause | null {
    return this.event?.state === 'paused' ? { ...this.event.pause } : null;
  }
  snapshot(): DebugSnapshot {
    if (!this.isPaused) {
      throw new Error('The Group is not debug-paused');
    }
    return this.debug!.snapshot();
  }
  setBreakpoints(
    breakpoints: readonly SourceBreakpoint[],
  ): ResolvedBreakpoint[] {
    // Use the same validation and resolution as live mode, even before Load.
    const resolved = this.debug!.setBreakpoints(breakpoints);
    this.breaks = breakpoints.map(b => ({ ...b }));
    this.configure();
    return resolved;
  }
  clearBreakpoints(): void {
    this.setBreakpoints([]);
  }
  /**
   * With `recoveryPause`, replay also stops at each recorded Recovery Pause
   * before re-applying its `debug-choice`; any continue re-applies it.
   */
  pauseOn(options: {
    error?: boolean;
    limitFault?: boolean;
    recoveryPause?: boolean;
  }): void {
    this.faults = {
      error: options.error ?? false,
      limitFault: options.limitFault ?? false,
      recoveryPause: options.recoveryPause ?? false,
    };
    this.configure();
  }
  resume(): ReplayResult {
    return this.advance('resume');
  }
  step(): ReplayResult {
    return this.forward('step');
  }
  stepOver(): ReplayResult {
    return this.forward('stepOver');
  }
  stepOut(): ReplayResult {
    return this.forward('stepOut');
  }

  /** Stop before a zero-based Host Input; seeking backwards replays from the start. */
  runToHostInput(index: number): ReplayResult {
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= this.hostInputCount
    ) {
      throw new Error('Host Input index is out of range');
    }
    this.restart();
    for (;;) {
      const event = this.event;
      if (!event) {
        throw new Error('Host Input was not reached');
      }
      if (
        (event.state === 'input' ||
          (event.state === 'paused' &&
            event.pause.hostInputIndex !== undefined)) &&
        (event.state === 'paused'
          ? event.pause.hostInputIndex
          : event.hostInputIndex) === index
      ) {
        this.inputIndex = index;
        return event.state === 'paused'
          ? { state: 'paused', pause: event.pause }
          : {
              state: 'input',
              hostInputIndex: index,
              ...(event.applied ? { applied: true } : {}),
            };
      }
      this.next();
    }
  }

  /** Previous statement in execution order, reconstructed without a recording. */
  reverseStep(): ReplayResult {
    if (!this.hostInputCount) {
      return { state: 'ended' };
    }
    const target = this.isPaused ? this.position() : null;
    if (!target && !this.ended) {
      throw new Error('Reverse step requires a pause or the end of the Trace');
    }
    this.scanning = true;
    this.restart();
    let previous: string | null = null;
    for (;;) {
      const event = this.next();
      if (!event) {
        break;
      }
      if (event.state !== 'paused') {
        continue;
      }
      const position = this.position();
      if (position === target) {
        break;
      }
      const p = event.pause;
      // With `recoveryPause` on, a Recovery Pause is a place to land too.
      if (
        p.reason === 'recoveryPause' ||
        this.loadedSources.some(
          s => s.unit.name === p.unit && s.statements.includes(p.pc),
        )
      ) {
        previous = position;
      }
    }
    this.restart();
    if (!previous) {
      this.scanning = false;
      this.configure();
      return this.runToHostInput(0);
    }
    for (;;) {
      const event = this.next();
      if (!event) {
        throw new Error('Reverse statement was not reached');
      }
      if (event.state === 'paused' && this.position() === previous) {
        this.scanning = false;
        this.configure();
        return { state: 'paused', pause: event.pause };
      }
    }
  }

  private position(): string {
    const p = this.current!;
    const run = this.snapshot()
      .scripts.flatMap(s => s.runs)
      .find(r => r.id === p.run)!;
    return JSON.stringify([
      this.output.length,
      p.run,
      p.unit,
      p.pc,
      run.fuel,
      p.error?.toString(),
      p.limit,
    ]);
  }
  private forward(action: ReplayAction): ReplayResult {
    if (!this.isPaused) {
      throw new Error('The Group is not debug-paused');
    }
    return this.advance(action);
  }
  private advance(action: ReplayAction): ReplayResult {
    for (;;) {
      const event = this.next(action);
      action = 'resume';
      if (!event) {
        return { state: 'ended' };
      }
      if (event.state === 'paused') {
        return { state: 'paused', pause: event.pause };
      }
    }
  }
  private next(action: ReplayAction = 'resume'): ReplayEvent | null {
    this.configure();
    const next = this.driver.next(action);
    if (next.done) {
      this.event = null;
      this.ended = true;
      this.inputIndex = this.hostInputCount;
      const expected = this.lines.filter(l => l && !l.startsWith('#'));
      for (let i = 0; i < Math.max(expected.length, this.output.length); i++) {
        if (
          expected[i] === undefined ||
          this.output[i] === undefined ||
          !same(expected[i]!, this.output[i]!)
        ) {
          throw new Error(
            `Trace diverged at record ${i + 1}: expected ${expected[i] ?? '(end)'}, got ${this.output[i] ?? '(end)'}`,
          );
        }
      }
      return null;
    }
    this.event = next.value;
    if (next.value.state === 'pumped') {
      this.completedReports.push(...next.value.result.reports);
    }
    this.inputIndex =
      (next.value.state === 'paused'
        ? next.value.pause.hostInputIndex
        : undefined) ?? next.value.hostInputIndex;
    this.configure(next.value.state === 'input');
    return next.value;
  }
  private configure(refresh = false): void {
    if (!this.group || !this.debug) {
      return;
    }
    if (refresh) {
      // Replace registrations too: a Reload can remove extension units.
      this.debug = new LiveDebugger(this.group, { now: () => 0n });
      this.loadedSources = this.group.debug().sources();
      for (const s of this.loadedSources) {
        this.debug.registerSource(s.unit, s.script);
      }
    }
    const resolved = this.debug.setBreakpoints(this.breaks);
    this.debug.pauseOn(this.faults);
    if (this.scanning) {
      this.group.debug().breakAt([
        ...resolved.flatMap(b => (b.instruction ? [b.instruction] : [])),
        ...this.loadedSources.flatMap(s =>
          s.statements.map(pc => ({
            pc,
            unit: s.unit.name,
            script: s.script,
          })),
        ),
      ]);
    }
  }
  private restart(): void {
    this.output = [];
    this.event = null;
    this.ended = false;
    this.inputIndex = 0;
    this.completedReports = [];
    this.driver = replayTrace(
      file => this.sources.get(file)!,
      this.setup,
      this.lines,
      {
        trace: this.output,
        debugChoice: true,
        configureDebug: group => {
          this.group = group;
          this.debug = new LiveDebugger(group, { now: () => 0n });
          this.configure(true);
        },
      },
    );
    // Start at the first input, before Load, so setting breakpoints runs no Script.
    const next = this.driver.next();
    if (next.done) {
      this.ended = true;
    } else {
      this.event = next.value;
    }
  }
}

/** Browser-safe live Host facade. Script lifecycle and Grants belong to the Host. */
export class LiveDebugger {
  private readonly controller: DebugController;
  private readonly sources = new Map<
    string,
    { script?: string; sourceMap?: CompactSourceMap; unit: CodeUnit }
  >();
  private breakpoints: SourceBreakpoint[] = [];
  private readonly pausable: () => bigint;

  constructor(
    private readonly group: TsGroup,
    private readonly environment: { now(): bigint },
  ) {
    this.controller = group.debug();
    this.pausable = pausableClock(
      () => this.environment.now(),
      () => this.controller.pausedTime(),
    );
  }
  get isPaused(): boolean {
    return this.controller.isPaused;
  }
  get current(): DebugPause | null {
    const raw = this.controller.current;
    return raw ? this.mapPause(raw) : null;
  }

  /** Register the exact lowering used by the Host, including Library units.
   * Register replacement code (and its matching Compact source map, if any)
   * after a successful Reload to rebind breakpoints.
   */
  registerSource(
    unit: CodeUnit,
    script?: string,
    sourceMap?: CompactSourceMap,
  ): void {
    this.sources.set(JSON.stringify([unit.name, script]), {
      unit,
      ...(script ? { script } : {}),
      ...(sourceMap ? { sourceMap } : {}),
    });
    this.resolveBreakpoints();
  }
  setBreakpoints(
    breakpoints: readonly SourceBreakpoint[],
  ): ResolvedBreakpoint[] {
    for (const b of breakpoints) {
      if (
        !Number.isSafeInteger(b.line) ||
        b.line < 1 ||
        (b.col !== undefined && (!Number.isSafeInteger(b.col) || b.col < 1))
      ) {
        throw new Error('Breakpoint positions must be positive integers');
      }
    }
    this.breakpoints = breakpoints.map(b => ({ ...b }));
    return this.resolveBreakpoints();
  }
  clearBreakpoints(): void {
    this.setBreakpoints([]);
  }
  pauseOn(options: {
    error?: boolean;
    limitFault?: boolean;
    recoveryPause?: boolean;
    uncaughtError?: boolean;
  }): void {
    this.controller.pauseOn(options);
  }
  /**
   * A Debugger Choice at a Recovery Pause (ADR 0196): each argument is an
   * expression evaluated in the innermost frame. A refusal keeps the pause.
   */
  chooseOffer(
    name: string,
    args: readonly string[] = [],
  ): DebugResult | { refused: string } {
    const result = this.controller.chooseOffer(name, args);
    return 'refused' in result ? result : this.result(result);
  }
  /** Declines a Recovery Pause: exited `finally` blocks run, the Run ends `errored`. */
  unwind(): DebugResult {
    return this.result(this.controller.unwind());
  }
  snapshot(options?: { includeSynthetic?: boolean }): DebugSnapshot {
    const raw = this.controller.snapshot();
    const includeSynthetic = options?.includeSynthetic === true;
    return {
      ...raw,
      scripts: raw.scripts.map(script => ({
        ...script,
        runs: script.runs.map(run => ({
          ...run,
          frames: run.frames.map(frame => {
            const sourceMap = this.sourceMapFor(frame.unit, script.name);
            if (!sourceMap) {
              return frame;
            }
            const mapped = mapGeneratedPosition(
              sourceMap,
              frame.line,
              frame.col,
            );
            return {
              ...frame,
              ...(mapped ? { line: mapped.line, col: mapped.col } : {}),
              locals: filterCompactLocals(
                frame.locals,
                sourceMap,
                includeSynthetic,
              ),
            };
          }),
        })),
      })),
    };
  }
  /**
   * Evaluates a watch expression in the paused Run's frame. For Compact units,
   * translates Compact syntax (including zero-based indexing and renamed local
   * variables) before evaluating against the Core.
   */
  evaluateWatch(expression: string, frameIndex?: number): DebugEvaluation {
    const pause = this.controller.current;
    if (!pause) {
      return { error: 'The Group is not debug-paused' };
    }
    const rawSnapshot = this.controller.snapshot();
    const run = rawSnapshot.scripts
      .find(s => s.name === pause.script)
      ?.runs.find(r => r.id === pause.run);
    const frame = run?.frames[frameIndex ?? run.frames.length - 1];
    const sourceMap = frame
      ? this.sourceMapFor(frame.unit, pause.script)
      : this.sourceMapFor(pause.unit, pause.script);
    if (sourceMap) {
      const translated = transpileExpression(expression, {
        localRenames: sourceMap.localRenames,
      });
      if (!translated.ok) {
        const first = translated.diagnostics[0]!;
        return { error: first.message, line: first.line };
      }
      return this.controller.evaluate(translated.body, frameIndex);
    }
    return this.controller.evaluate(`return ${expression}`, frameIndex);
  }
  /** Epoch microseconds supplied by the Host, less cumulative paused wall time. */
  clock(): bigint {
    return this.pausable();
  }
  pump(now = this.clock(), options?: PumpOptions): DebugResult {
    return this.result(this.group.pump(now, options));
  }
  resume(): DebugResult {
    return this.result(this.controller.resume());
  }
  step(): DebugResult {
    return this.stepSkippingSynthetic('step');
  }
  stepOver(): DebugResult {
    return this.stepSkippingSynthetic('stepOver');
  }
  stepOut(): DebugResult {
    return this.stepSkippingSynthetic('stepOut');
  }
  /** The paused Run's effects that Fix and Continue would make happen again. */
  repeatedEffects(): RepeatedEffect[] {
    return this.pausedRun().repeated;
  }
  /**
   * Fix and Continue (ADR 0068): rewind the paused Run, Reload its Script from
   * source with the mailbox kept, and pause where its message runs again.
   * unit is source's lowering, to rebind breakpoints (with optional Compact
   * source map).
   */
  fixAndContinue(
    source: string,
    carry: CarryOver,
    unit: CodeUnit,
    sourceMap?: CompactSourceMap,
  ): DebugResult {
    const pause = this.controller.current!;
    if (!this.pausedRun().rewindable) {
      throw new Error(
        `${pause.run} has passed a Suspension Point, so it can't be rewound`,
      );
    }
    const script = this.group.script(pause.script)!;
    script.rewindRun(pause.run);
    const landed = this.controller.resume();
    if (landed.state !== 'rewound') {
      throw new Error(`The Rewind of ${pause.run} didn't land`);
    }
    script.reload(source, carry, { keepMailbox: true });
    this.registerSource(unit, pause.script, sourceMap);
    this.controller.pauseAtNextStart(pause.script);
    return this.pump(this.clock());
  }

  private sourceEntryFor(unit: string, script?: string) {
    return (
      this.sources.get(JSON.stringify([unit, script])) ??
      this.sources.get(JSON.stringify([unit, undefined])) ??
      (!script
        ? [...this.sources.values()].find(s => s.unit.name === unit)
        : undefined)
    );
  }
  private sourceMapFor(
    unit: string,
    script?: string,
  ): CompactSourceMap | undefined {
    return this.sourceEntryFor(unit, script)?.sourceMap;
  }
  private mapPause(pause: DebugPause): DebugPause {
    const sourceMap = this.sourceMapFor(pause.unit, pause.script);
    const mapped = sourceMap
      ? mapGeneratedPosition(sourceMap, pause.line, pause.col)
      : undefined;
    const recovery = pause.recovery
      ? {
          ...pause.recovery,
          offers: pause.recovery.offers.map(offer => {
            const offerMap = this.sourceMapFor(offer.at.unit, pause.script);
            const offerPos = offerMap
              ? mapGeneratedPosition(offerMap, offer.at.line, offer.at.col)
              : undefined;
            return offerPos
              ? {
                  ...offer,
                  at: {
                    ...offer.at,
                    line: offerPos.line,
                    col: offerPos.col,
                  },
                }
              : offer;
          }),
        }
      : undefined;
    return {
      ...pause,
      ...(mapped ? { line: mapped.line, col: mapped.col } : {}),
      ...(recovery ? { recovery } : {}),
    };
  }
  private frameDepth(pause: DebugPause): number {
    const raw = this.controller.snapshot();
    const run = raw.scripts
      .find(s => s.name === pause.script)
      ?.runs.find(r => r.id === pause.run);
    return run?.frames.length ?? 0;
  }
  private advanceStep(action: 'step' | 'stepOut' | 'stepOver'): PumpResult {
    return action === 'step'
      ? this.controller.step()
      : action === 'stepOver'
        ? this.controller.stepOver()
        : this.controller.stepOut();
  }
  private stepSkippingSynthetic(
    kind: 'step' | 'stepOut' | 'stepOver',
  ): DebugResult {
    const startRaw = this.controller.current;
    const startMapped = startRaw ? this.mapPause(startRaw) : null;
    const startDepth = startRaw ? this.frameDepth(startRaw) : 0;

    let res = this.advanceStep(kind);
    for (let guard = 0; guard < 128; guard++) {
      const pause = this.controller.current;
      if (!pause || pause.reason !== 'step') {
        break;
      }
      const sourceMap = this.sourceMapFor(pause.unit, pause.script);
      if (!sourceMap) {
        break;
      }
      const mapped = mapGeneratedPosition(sourceMap, pause.line, pause.col);
      if (!mapped) {
        break;
      }
      const sameAuthoredLine =
        startMapped !== null &&
        startMapped.unit === pause.unit &&
        startMapped.line === mapped.line &&
        this.frameDepth(pause) === startDepth;
      // Keep advancing across purely synthetic statements (hoisted temps /
      // temp clearing) or multiple generated statements belonging to the same
      // authored `.nt` line at the same call depth.
      if (!mapped.synthetic && !sameAuthoredLine) {
        break;
      }
      res = this.advanceStep(kind === 'stepOut' ? 'step' : kind);
    }
    return this.result(res);
  }
  private pausedRun(): DebugSnapshot['scripts'][number]['runs'][number] {
    const pause = this.controller.current;
    if (!pause) {
      throw new Error('The Group is not debug-paused');
    }
    return this.snapshot()
      .scripts.find(s => s.name === pause.script)!
      .runs.find(r => r.id === pause.run)!;
  }
  private result(result: PumpResult): DebugResult {
    const pause = this.controller.current;
    if (pause) {
      return { state: 'paused', pause: this.mapPause(pause) };
    }
    if (!result.reports.length) {
      return result;
    }
    return {
      ...result,
      reports: result.reports.map(report => {
        if (report.kind !== 'run end' || !report.at) {
          return report;
        }
        const sourceMap = this.sourceMapFor(report.at.unit, report.script);
        const mapped = sourceMap
          ? mapGeneratedPosition(sourceMap, report.at.line, report.at.col)
          : undefined;
        return mapped
          ? {
              ...report,
              at: { ...report.at, line: mapped.line, col: mapped.col },
            }
          : report;
      }),
    };
  }
  private resolveBreakpoints(): ResolvedBreakpoint[] {
    const resolved = this.breakpoints.map((b): ResolvedBreakpoint => {
      const source = this.sourceEntryFor(b.unit, b.script);
      if (!source) {
        return { ...b, verified: false };
      }
      if (source.sourceMap) {
        const sourceMap = source.sourceMap;
        type Candidate = {
          col: number;
          pc: number;
          synthetic: boolean;
        };
        const matches: Candidate[] = [];
        for (let pc = 0; pc < source.unit.code.length; pc++) {
          const ins = source.unit.code[pc]!;
          const mapped = mapGeneratedPosition(sourceMap, ins.line, ins.col);
          if (!mapped || mapped.line !== b.line) {
            continue;
          }
          if (b.col !== undefined && mapped.col < b.col) {
            continue;
          }
          matches.push({ pc, col: mapped.col, synthetic: mapped.synthetic });
        }
        if (!matches.length) {
          return { ...b, verified: false };
        }
        const nonSynthetic = matches.filter(m => !m.synthetic);
        const pool = nonSynthetic.length ? nonSynthetic : matches;
        const chosen =
          b.col === undefined
            ? pool[0]!
            : pool.reduce((best, cur) =>
                cur.col < best.col || (cur.col === best.col && cur.pc < best.pc)
                  ? cur
                  : best,
              );
        const instruction: DebugInstruction = {
          pc: chosen.pc,
          unit: b.unit,
          ...(b.script ? { script: b.script } : {}),
          ...(b.run ? { run: b.run } : {}),
        };
        return { ...b, col: chosen.col, verified: true, instruction };
      }
      // Keep breakpoints on their requested line. A blank line is unverified.
      // A line-only breakpoint uses its first emitted instruction. With a column,
      // pick the nearest mapped column at or after the requested column, then
      // the first instruction at that position in execution order.
      const columns =
        source.unit.code
          .filter(i => i.line === b.line && i.col >= (b.col ?? 1))
          .map(i => i.col) ?? [];
      if (!columns.length) {
        return { ...b, verified: false };
      }
      const col =
        b.col === undefined
          ? source.unit.code.find(i => i.line === b.line)!.col
          : Math.min(...columns);
      const pc = source.unit.code.findIndex(
        i => i.line === b.line && i.col === col,
      );
      const instruction: DebugInstruction = {
        pc,
        unit: b.unit,
        ...(b.script ? { script: b.script } : {}),
        ...(b.run ? { run: b.run } : {}),
      };
      return { ...b, col, verified: true, instruction };
    });
    this.controller.breakAt(
      resolved.flatMap(b => (b.instruction ? [b.instruction] : [])),
    );
    return resolved;
  }
}

/** Session-style views of every Script, read without the Inspect Host Input. */
export const renderDebugView = (
  snapshot: DebugSnapshot,
  what: 'runs' | 'mailbox' | 'vars',
): string[] =>
  snapshot.scripts.flatMap(script => {
    const prefix = `[${script.name}] `;
    if (what === 'vars') {
      return script.vars.map(
        ([name, value]) => `${prefix}${name} = ${value.toString()}`,
      );
    }
    if (what === 'mailbox') {
      return script.mailbox.map(
        m =>
          `${prefix}${m.delivery ?? m.from} ${m.message.name} ${list(...(m.message.args ?? [])).toString()}`,
      );
    }
    return script.runs.map(
      r =>
        prefix +
        [
          r.id,
          r.status,
          r.handler,
          ...(r.status === 'suspended'
            ? [
                r.wait,
                ...(r.until === undefined
                  ? []
                  : ['until', formatInstant(r.until)]),
                ...(r.calls ?? []),
              ]
            : []),
          'segment',
          r.segment,
          'fuel',
          r.fuel,
        ].join(' '),
    );
  });

/**
 * Each Script's Variable `name` in source form, to paste into a Script or test.
 * A Function Value or Host Object has none, so its row says so.
 */
export const copyDebugVar = (snapshot: DebugSnapshot, name: string): string[] =>
  snapshot.scripts.flatMap(script =>
    script.vars
      .filter(([n]) => n === name)
      .map(([, value]) =>
        isReadable(value)
          ? `[${script.name}] ${name} = ${sourceForm(value)}`
          : `[${script.name}] ${name} is not readable as source: ${value.toString()}`,
      ),
  );
