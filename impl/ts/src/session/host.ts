// Chapter 12: the Session Host, an ordinary Host that turns Entries into
// Host Inputs on one Session Script, and prints what comes back. It does no
// I/O of its own: its Environment supplies the Clock and takes the Trace.
import {
  buildSetupGroup,
  capabilityOperations,
  immutableSetup,
  operationDeclarations,
  shapeOf,
  type Setup,
  type OperationSpec,
} from '../setup';
import { exportManifest } from '../manifest';
import {
  defineValueCapability,
  type Call,
  type CapabilityDef,
  type Grant,
  type ValueOperation,
} from '../capabilities';
import { checkSource } from '../checker';
import type { DebugController } from '../debug';
import { formatInstant, parseInstant } from '../dates';
import {
  HostError,
  LoadError,
  ScriptError,
  type LoadDiagnostic,
} from '../errors';
import {
  restore,
  type SessionControls,
  type TsGroup,
  type Inspection,
  type LimitOverride,
  type PumpResult,
  type Report,
  type RunEvent,
  type TsScript,
} from '../group';
import { defaultLimits } from '../machine';
import { compileLibrary, type Library } from '../library';
import { textForm, waitUs } from '../operations';
import { parseEntry, parseSource } from '../parser';
import { functionDoc, leadingDoc } from '../documentation';
import {
  apropos,
  builtinDeclared,
  describe as describeName,
  libraryDeclared,
  sessionDeclared,
  type Names,
} from './describe';
import type { SemanticElement } from '../semantic';
import { localeCapability, type LocaleImpl } from '../locale-capability';
import {
  calendarCapability,
  clockCapability,
  consoleCapability,
  type CalendarImpl,
} from '../standard-capabilities';
import type { NotificationRouter } from '../notify/router';
import { storeCapability } from '../store-capability';
import { userCapability, type UserImpl } from '../user-capability';
import {
  decodeContents,
  encodeContents,
  memoryStores,
  sessionQuotas,
  StoreContentsError,
  type Stores,
} from '../store/index';
import type { SyntaxNode } from '../syntax';
import { readDisplay } from '../readers';
import { listValues, map, nothing, text, type Value } from '../values';
import { viewSource } from '../view';
import { SessionObjects } from './objects';
import type { HostObject } from '../objects';
import { inspectReader, pauseCommands } from '../generated/session';
import { propertyNames, valueRows } from './inspect';
import { Observation } from './observe';
import { errorText, offerCall, recoveryPauseLines, type At } from './recovery';
import { hostFailure, stubLine, Stubs, type Stub } from './stubs';
import type { TranscriptItem } from './transcript';

export type SessionEnvironment = {
  /**
   * The Host functions of the Standard Capabilities this Host has built in
   * for `:grant`, besides `clock`; each answer is recorded as a `~` line.
   */
  builtIns?: { calendar?: CalendarImpl; locale?: LocaleImpl };
  /** Fresh, deterministic immediate Host capabilities, also supplied during replay.
   * They must not perform external I/O; their state belongs to this session. */
  capabilities?(): readonly CapabilityDef<unknown>[];
  /** A real Clock reading, in epoch microseconds. */
  now(): bigint;
  /** Initial bindings and all later objects/actions use the recording adapter. */
  objects?(context: SessionObjects): Record<string, HostObject>;
  /** Internal replay source; original native callbacks are never consulted. */
  objectTranscript?: readonly TranscriptItem[];
  /** A user Library's source, for `:library` given a path. */
  readFile?(path: string): string;
  /** A Store's contents, from the file `:store load` names. */
  readStoreFile?(path: string): string;
  /**
   * Receives the session as its Session Transcript records it, item by item:
   * each Entry and Session Command in its recorded form, each real Clock
   * reading before its Pump, each line typed for `read`, and each line printed.
   */
  record?(item: TranscriptItem): void;
  resolveObject?(kind: string, id: string): { native: unknown } | undefined;
  /**
   * Receives the value an expression Entry or `:inspect` echoes, with its Run,
   * for tooling that copies it. It changes nothing the session prints.
   */
  result?(run: string, value: Value): void;
  /** Receives each line of the Group's Trace, without its LF. */
  trace?(line: string): void;
  /**
   * TS tooling only: a `:fix` landed at a debugger pause, or a Debugger
   * Choice was made, which a Transcript can't replay (ADR 0072, ADR 0196).
   * The Transcript ends before the last `dropped` items recorded, which came
   * from the Host call whose Pump paused. Called once; recording goes on, for
   * a console, but isn't Transcript.
   */
  transcriptEnds?(dropped: number): void;
  /** Writes a file of `:export`, given a directory. */
  writeFile?(directory: string, file: string, text: string): void;
  /** Writes a Store's contents to the file `:store save` names. */
  writeStoreFile?(path: string, text: string): void;
};

/** What the Session Host waits for before it returns the prompt. */
export type Waiting =
  | { k: 'prompt' }
  /** The Foreground Run waits on `console`'s `read`. */
  | { k: 'read' }
  /** The Foreground Run waits on a `user` prompt (chapter 12, Prompts). */
  | { call: string; k: 'user'; prompt: UserPrompt }
  /** The Foreground Run waits only for a deadline, so the Host sleeps. */
  | { at: bigint; k: 'deadline' }
  /**
   * A debugger paused the Group mid-Pump. Tooling only: the pause is not a
   * Host Input, and the Pump's lines print when it completes.
   */
  | { k: 'paused' };

/**
 * A `user` prompt, as the person sees it. An omitted prompt, default or
 * title is "".
 */
export type UserPrompt =
  | { k: 'confirm'; message: string }
  | {
      items: readonly string[];
      k: 'choose';
      multiple: boolean;
      prompt: string;
    }
  | { fallback: string; k: 'enter'; message: string };

/** How a debugger continues a paused Pump. */
export type DebugAction = 'resume' | 'step' | 'stepOver' | 'stepOut';

/** Where one declaration of the session source sits in the loaded code. */
export type SourcePlacement = {
  /** How many lines it has. */
  lines: number;
  /** The declaration's first line in the session source, from 1. */
  sourceLine: number;
  /** The code unit it was loaded in, and its first line there. */
  unit: string;
  unitLine: number;
};

const NAME = 'session';
/** How many arguments a mock Operation takes, each an Optional `any`. */
export const MOCK_ARGUMENTS = 8;

/** A mock Operation `:mock` defined (chapter 12, Session Commands). */
export type Mock = {
  capability: string;
  mode: 'immediate' | 'suspending' | 'fire-and-forget';
  operation: string;
};
const MODES = new Set<string>(['immediate', 'suspending', 'fire-and-forget']);
// The Standard Capabilities a Session Host may build in, for `:grant`, and
// the binding each takes when `:grant` gives none.
const BUILT_IN = new Set(['clock', 'calendar', 'locale', 'store', 'user']);
const DEFAULT_BINDING: Record<string, string> = {
  calendar: 'UTC',
  locale: 'und',
  store: 'default',
};
// What the Session Store's Operations cost (chapter 12, Sessions).
const STORE_COSTS = {
  watch: { fuel: 4 },
  unwatch: { fuel: 2 },
  get: { fuel: 2 },
  keys: { fuel: 2 },
  set: { fuel: 4 },
  delete: { fuel: 4 },
  increment: { fuel: 4 },
  swap: { fuel: 4 },
};
// The Operations of each Standard Capability the Host answers.
const OPERATIONS: Record<string, readonly string[]> = {
  calendar: ['today', 'now', 'toCivil', 'toInstant', 'offset', 'zone'],
  user: ['confirm', 'choose', 'enter', 'notify'],
  locale: [
    'compare',
    'rank',
    'upper',
    'lower',
    'numberSymbols',
    'monthNames',
    'dayNames',
    'tag',
  ],
};
// A restored prompt, from its call's Operation and arguments.
const promptOf = (operation: string, args: readonly Value[]): UserPrompt => {
  const option = (key: string) => {
    const v = args[1]?.kind === 'map' ? args[1].get(key) : undefined;
    return v?.kind === 'nothing' ? undefined : v;
  };
  const message = args[0]!.asText() ?? '';
  return operation === 'confirm'
    ? { k: 'confirm', message }
    : operation === 'enter'
      ? { k: 'enter', message, fallback: option('default')?.asText() ?? '' }
      : {
          k: 'choose',
          items: Array.from({ length: args[0]!.length }, (_, i) =>
            args[0]!.index(i + 1).asText()!,
          ),
          prompt: option('prompt')?.asText() ?? '',
          multiple: option('multiple')?.asBool() === true,
        };
};
const free = (operations: readonly string[]) =>
  Object.fromEntries(operations.map(op => [op, { fuel: 0 }]));
// A user Library's version; replacing one keeps it.
const LIBRARY_VERSION = '1';
const terminalEffects = (reports: readonly Report[]) =>
  reports.some(r => r.kind === 'stop' && r.reason === 'effect state unknown');
const effectFailureText = (r: Extract<Report, { kind: 'effect failure' }>) =>
  `! effect failure grant=${r.grant} segment=${r.segment} phase=${r.phase} status=${r.status}${r.scope ? ` scope=${r.scope}` : ''}`;
// The limits a Delivery may override, by their `ts` names (chapter 12, `:limits`).
const OVERRIDABLE = [
  'fuelPerRun',
  'allocPerRun',
  'maxWaitMs',
  'maxJoin',
] as const;
const NAME_TEXT = /^[\p{L}_][\p{L}\p{N}_]*$/u;

// What `:save` keeps: a checkpoint of the Group and its watches, and the
// Session Host's own state.
type Saved = {
  checkpoint: Uint8Array;
  deadline: bigint | undefined;
  declarations: Declaration[];
  expressions: Set<string>;
  implicit: Set<string>;
  inspections: Set<string>;
  lastClock: bigint | null;
  lastEntry: number;
  lastSeg: Map<string, Extract<RunEvent, { k: 'seg' }>>;
  latest: { delivery: string; run?: string } | null;
  limits: LimitOverride;
  observation: Observation;
  placements: Map<string, Placement>;
  stubs: Stubs;
  unitDocs: Map<string, Map<string, string>>;
  units: number;
  virtual: bigint | null;
};

// A Library file's source as a Transcript can record it: its lines, each
// ended by an LF.
const librarySource = (file: string): string =>
  file.endsWith('\n') ? file : `${file}\n`;

// A refused Session Command or Entry (chapter 12, Output).
class RefusedError extends Error {}
const refuse = (reason: string): never => {
  throw new RefusedError(reason);
};

// One declaration of the session source, with the names it declares.
type Declaration = {
  kind: 'use' | 'handler' | 'function' | 'constant' | 'variable';
  /** For a `use` line: its Library, and each imported name with its local name. */
  library?: string;
  names: string[];
  source: string;
  /** The code unit it was loaded in, and its first line there. */
  unit?: string;
  unitLine?: number;
  uses?: { local: string; name: string }[];
};

// Where an Entry's lines sit in the code unit made for it.
type Placement = { col: number; line: number };

const lineCount = (source: string) => source.split('\n').length;
const lines = (t: string) => t.split(/\r\n|\n|\r/);
const nodes = (node: SyntaxNode) =>
  node.children.filter((c): c is SyntaxNode => c.kind === 'node');

/** A Session Host for one session (chapter 12). */
export class SessionHost {
  private group: TsGroup | null = null;
  // The Session-only controls of `group`, from its port.
  private controls: SessionControls | null = null;
  private objectSession: SessionObjects | null = null;
  private objectBindings: Record<string, HostObject> = {};
  private script: TsScript | null = null;
  private declarations: Declaration[] = [];
  // The implicit Handlers the Script still has, until a Reload drops them.
  private implicit = new Set<string>();
  private lastEntry = 0;
  private lastClock: bigint | null = null;
  // Code units made for statement and expression Entries.
  private placements = new Map<string, Placement>();
  private expressions = new Set<string>(); // deliveries of expression Entries
  private inspections = new Set<string>();
  private inspecting = false;
  private reader: Value | null = null;
  private foreground: { delivery: string; run?: string } | null = null;
  private lastSeg = new Map<string, Extract<RunEvent, { k: 'seg' }>>();
  private writes = new Map<string, Value>();
  private reads = new Map<string, { call: Call<unknown>; run?: string }>();
  // Unanswered `user` prompts, and each `notify`'s line, by call.
  private prompts = new Map<
    string,
    { call: Call<unknown>; prompt: UserPrompt; run?: string }
  >();
  private notes = new Map<string, string>();
  private events: RunEvent[] = [];
  private state: Waiting = { k: 'prompt' };
  // The Script's code units: an extension is named after their count.
  private units = 1;
  private deadline: bigint | undefined;
  private setup0 = immutableSetup({
    scripts: [
      {
        name: NAME,
        source: '(empty)',
        text: '',
        grants: { console: { ops: 'all' } },
      },
    ],
    operations: [],
    libraries: [],
    standard: [
      {
        capability: 'console',
        costs: { write: { fuel: 0 }, read: { fuel: 0 } },
      },
    ],
  });
  private stubs = new Stubs();
  // Mock calls, whose `call` lines print at their `call` records.
  private mockCalls = new Map<string, { args: Value[]; operation: string }>();
  // Suspending mock calls waiting for `:answer` or `:fail`.
  private readonly pending = new Map<string, Call<unknown>>();
  // A virtual Clock's instant, or null for the real Clock.
  private virtual: bigint | null = null;
  // The limit override later Entries are requested with.
  private limits: LimitOverride = {};
  // The latest Entry's Delivery, and its Run once it starts.
  private latest: { delivery: string; run?: string } | null = null;
  // The Session Script's Grants by name, fixed when the session starts.
  private grantsByName: Record<string, Grant<unknown>> = {};
  private declarations0: Record<string, CapabilityDef<unknown>> = {};
  // Compiled user Libraries, in the order added; their initial sources live in Setup.
  private readonly libraries = new Map<string, { library: Library }>();
  private readonly saves = new Map<string, Saved>();
  // Every Session Store, by name: in memory, starting empty, and outside
  // every save (chapter 12, The Session Store).
  private readonly stores: Stores;
  // Whether the router has admitted a Notification since the last Pump began.
  private notified = false;
  private readonly admitted = () => {
    this.notified = true;
  };
  private observation = new Observation();
  // The next Entry's Run is a Fuel Measurement.
  private measuring = false;

  private readonly extensions: ReadonlyMap<string, CapabilityDef<unknown>>;
  constructor(private readonly env: SessionEnvironment) {
    this.stores = memoryStores(sessionQuotas, this.admitted);
    const definitions = env.capabilities?.() ?? [];
    this.extensions = new Map(definitions.map(def => [def.name, def]));
    if (
      this.extensions.size !== definitions.length ||
      definitions.some(
        def =>
          def.name === 'console' ||
          BUILT_IN.has(def.name) ||
          def.lifecycle ||
          def.coordinator ||
          [...def.operations.values()].some(
            op => op.mode !== 'immediate' || op.scope || op.segmentBound,
          ),
      )
    ) {
      throw new Error(
        'Session extensions must be distinct deterministic immediate capabilities',
      );
    }
  }

  /** What the Host waits for before returning the prompt. */
  get waiting(): Waiting {
    return this.state;
  }

  /** The session source: its declarations, in the order entered. */
  get source(): string {
    return this.sessionSource(this.declarations);
  }

  /** The latest Entry's Run, once it has started; its background lines carry `[<run>] `. */
  get latestRun(): string | undefined {
    return this.latest?.run;
  }

  /** Whether the session has started, so its Grants are fixed. */
  get started(): boolean {
    return this.group !== null;
  }

  /** Whether the Clock is virtual, so only `:clock` commands move it. */
  get virtualClock(): boolean {
    return this.virtual !== null;
  }

  /** The next deadline a background Pump is due at, if any. */
  get nextDeadline(): bigint | undefined {
    return this.deadline;
  }

  /** The immutable declaration of the live Group, also consumed by Trace replay. */
  get setup(): Setup {
    if (!this.objectSession?.items.length) {
      return this.setup0;
    }
    return immutableSetup({
      ...this.setup0,
      sessionObjects: structuredClone(
        this.recordedItems.slice(
          0,
          this.transcriptEnd ?? this.recordedItems.length,
        ),
      ),
    });
  }

  /** The Host Manifest derived from the Session Setup, without starting it. */
  exportManifest(): string {
    const built = buildSetupGroup(this.setup0, this.capabilities(), {
      name: NAME,
    });
    // An empty declaration loads no code and invokes no Host functions.
    built.load(built.group, NAME);
    return exportManifest({
      kind: 'session',
      version: '1',
      grants: built.grants.get(NAME)!,
    });
  }

  /** Where each declaration of the session source is in the loaded code. */
  get placementsOfSource(): SourcePlacement[] {
    const out: SourcePlacement[] = [];
    let line = 1;
    for (const d of this.declarations) {
      const lines = lineCount(d.source);
      if (d.unit !== undefined) {
        out.push({
          sourceLine: line,
          lines,
          unit: d.unit,
          unitLine: d.unitLine!,
        });
      }
      line += lines;
    }
    return out;
  }

  /**
   * TS tooling only: the debug controller of the session's Group, once the
   * session has started. A Pump it pauses waits as `paused` until
   * `continueDebug`; `:restore` replaces the Group and its controller.
   */
  debugController(): DebugController | null {
    if (!this.group) {
      return null;
    }
    return (this.controller ??= this.group.debug());
  }

  /**
   * Continues a debug-paused Pump. Returns the lines the Pump printed once it
   * completes, as it would have printed them without the pause.
   */
  continueDebug(action: DebugAction): string[] {
    const controller = this.controller;
    if (this.state.k !== 'paused' || !controller?.isPaused) {
      throw new Error('The session is not debug-paused');
    }
    // Resume or Step at a Recovery Pause declines it: a Debugger Choice.
    const decides = controller.current?.reason === 'recoveryPause';
    const result = controller[action]();
    if (decides) {
      this.endTranscript();
    }
    if (controller.isPaused) {
      return this.pauseLines();
    }
    return this.finished([...this.pumped(result), ...this.notifications()]);
  }

  /**
   * TS tooling only: a `:fix` landed at a debugger pause, which a Transcript
   * can't replay, so it records nothing from the Host call whose Pump paused
   * (ADR 0072).
   */
  get transcriptEnded(): boolean {
    return this.transcriptEnd !== null;
  }
  // The recorded items the Transcript keeps, once it has ended.
  private transcriptEnd: number | null = null;
  // What is entered at a pause isn't recorded, until a `:fix` lands.
  private unrecorded = false;
  // The recorded items before the latest Host call that could pause.
  private callStart = 0;

  // Each implicit Entry Handler the Script has, with its source, for a
  // `:fix` at a pause in its Run.
  private entryHandlers = new Map<string, string>();

  // Whether the last Pump returned `rewound`.
  private rewound = false;

  // The debug controller tooling asked for, on the current Group.
  private controller: DebugController | null = null;
  private paused() {
    if (this.state.k === 'paused') {
      throw new Error('The session is debug-paused');
    }
  }

  /**
   * Tooling's line prompt uses the same Entry classification as input(). A
   * leading doc block waits for the declaration it documents.
   */
  incomplete(source: string): boolean {
    const fuel = /^\s*:(?:fuel|inspect)\s+(\S.*)$/su.exec(source);
    if (fuel) {
      source = fuel[1]!;
    } else if (source.startsWith(':')) {
      return false;
    }
    const parsed = parseEntry(source, name => this.isHandler(name));
    return parsed.error
      ? parsed.incomplete
      : leadingDoc(parsed.tree) === 'pending';
  }

  /**
   * The Declaration Documentation of a current name or Handler Selector, as
   * binding precedence resolves it: the session's own declarations and
   * Imports, then the Built-ins. An Import resolves to its defining Library
   * declaration. It executes nothing.
   */
  documentation(name: string): Doc[] {
    const found = sessionDeclared(this.names, name);
    return docsOf(found.length ? found : builtinDeclared(name));
  }

  /**
   * A public Library export's Declaration Documentation, from the Library's
   * source, whether or not it is imported.
   */
  libraryDocumentation(library: string, name: string): Doc[] {
    return docsOf(libraryDeclared(this.names, library, name));
  }

  // What `:describe` and `:apropos` read. Only a Script Variable's value
  // reads the Group, as the explicit vars Host Input.
  private get names(): Names {
    return {
      declarations: this.declarations,
      has: name => this.has(name),
      refuse,
      unitDocs: this.unitDocs,
      libraries: new Map(
        [...this.libraries].map(([name, l]) => [name, l.library.source]),
      ),
      variable: name =>
        this.inspect()!
          .scripts.find(s => s.name === NAME)!
          .vars.find(([n]) => n === name)?.[1],
    };
  }

  /**
   * The Declaration Documentation of a Function Value's defining code, even
   * when calling it would raise `function gone`. A Lambda's is empty; null
   * means the value is not a Function Value.
   */
  functionDocumentation(value: Value): string | null {
    return functionDoc(value, this.unitDocs);
  }

  /**
   * Each defining-source version's Declaration Documentation, by unit
   * identity, kept before code changes can discard it (chapter 9).
   */
  private unitDocs = new Map<string, Map<string, string>>();
  private retainDocs() {
    for (const [unit, docs] of this.group?.scriptUnitDocs(NAME) ?? []) {
      if (docs.size && !this.unitDocs.has(unit)) {
        this.unitDocs.set(unit, docs);
      }
    }
  }

  /**
   * An Entry or a Session Command. Returns the lines it printed. At a
   * debugger pause, only the commands `session.toml` allows there: `:fix` of
   * the paused Run, and at a Recovery Pause, `:choose` and `:unwind`.
   */
  input(source: string): string[] {
    if (this.state.k === 'paused') {
      if (!pauseCommands.includes(/^:(\S*)/u.exec(source)?.[1] ?? '')) {
        this.paused();
      }
      // What is entered at a pause is outside the Transcript (ADR 0072).
      this.unrecorded = true;
      try {
        return this.printed(this.entry(source));
      } finally {
        this.unrecorded = false;
      }
    }
    this.callStart = this.recordedItems.length;
    this.recording = source.replace(/\n+$/, '');
    const out = this.entry(source);
    this.retainDocs();
    this.recorded();
    return this.finished(out);
  }

  // The Entry or Session Command, as its Transcript records it, until the
  // Pump it causes or the lines it prints.
  private recording: string | null = null;
  private readonly recordedItems: TranscriptItem[] = [];
  private record(item: TranscriptItem) {
    if (this.unrecorded) {
      return;
    }
    this.recordedItems.push(item);
    this.env.record?.(item);
  }
  private recorded() {
    if (this.recording !== null) {
      this.record({ k: 'input', source: this.recording });
      this.recording = null;
    }
  }
  // Ends a Host call: trace and Fuel rows follow its ordinary output.
  private printed(lines: string[]): string[] {
    const out = [...lines, ...this.observation.observed()];
    for (const text of out) {
      this.record({ k: 'output', text });
    }
    return out;
  }

  // Host Inputs are still queued. That Pump never causes another, so what
  // it leaves waits for the next Host call (chapter 12, The foreground).
  private finished(lines: string[]): string[] {
    const out = this.printed(lines);
    if (
      !this.group ||
      this.state.k === 'paused' ||
      !this.controls!.queuedInputs()
    ) {
      return out;
    }
    this.callStart = this.recordedItems.length;
    return [...out, ...this.printed(this.pump())];
  }

  private entry(source: string): string[] {
    if (source.startsWith(':')) {
      try {
        return this.command(source);
      } catch (error) {
        if (error instanceof RefusedError) {
          return [`! ${error.message}`];
        }
        throw error;
      }
    }
    this.start();
    const parsed = parseEntry(source, name => this.isHandler(name));
    if (parsed.error) {
      const t = parsed.error.tok;
      return [`! ${parsed.error.code} at ${t.line}:${t.col}`];
    }
    if (!documentable(parsed.tree, parsed.kind)) {
      return ['! bad arguments'];
    }
    if (parsed.kind === null) {
      return [];
    }
    if (parsed.kind === 'declaration') {
      return this.declare(source.replace(/\n+$/, ''));
    }
    return this.run(source.replace(/\n+$/, ''), parsed.kind === 'expression')
      .out;
  }

  /** Answers the Foreground Run's `read` with a line the user typed. */
  read(line: string): string[] {
    this.paused();
    this.callStart = this.recordedItems.length;
    const pending = [...this.reads].find(
      ([, r]) => r.run !== undefined && r.run === this.foreground?.run,
    );
    if (!pending) {
      return [];
    }
    this.reads.delete(pending[0]);
    this.record({ k: 'read', line });
    pending[1].call.answer(text(line));
    return this.finished(this.pump());
  }

  /**
   * Answers the Foreground Run's `user` prompt with what the person gave:
   * a boolean, the chosen item or items, the entered text, or Nothing.
   */
  answerPrompt(answer: Value): string[] {
    this.paused();
    this.callStart = this.recordedItems.length;
    const pending = [...this.prompts].find(
      ([, p]) => p.run !== undefined && p.run === this.foreground?.run,
    );
    if (!pending) {
      return [];
    }
    this.prompts.delete(pending[0]);
    this.record({ k: 'answer', call: pending[0], answer: answer.toString() });
    pending[1].call.answer(answer);
    return this.finished(this.pump());
  }

  /** `Inspect()`, which is the Host Input `vars`; null before the session starts. */
  inspect(): Inspection | null {
    this.recorded();
    const view = this.group?.inspect() ?? null;
    if (view) {
      this.objectSession?.snapshot(view.scripts);
    }
    return view;
  }
  /** Replay an external action at its recorded position. */
  replayObjectItem(item: TranscriptItem) {
    this.start();
    this.objectSession!.drain(item);
  }
  finishObjectReplay() {
    this.objectSession?.finish();
  }

  /** Pumps at a deadline, under a real Clock. */
  tick(): string[] {
    if (!this.group || this.state.k === 'paused') {
      return [];
    }
    this.callStart = this.recordedItems.length;
    return this.finished(this.pump());
  }

  // ------------------------------------------------------------- starting

  private start(setup = this.setup0) {
    if (this.group) {
      return;
    }
    const capabilities = this.capabilities(setup);
    this.objectSession = new SessionObjects(
      item => this.record(item),
      this.env.objectTranscript,
      this.env.objectTranscript === undefined ||
        !!this.env.objectTranscript?.some(i => i.k === 'envelope'),
    );
    const port = this.objectSession.port(e => this.events.push(e));
    const built = buildSetupGroup(setup, capabilities, {
      name: NAME,
      session: port,
      trace: line => this.env.trace?.(line),
    });
    const { group } = built;
    this.declarations0 = Object.fromEntries(capabilities);
    this.group = group;
    this.controls = port.controls!;
    this.objectSession.attach(group, port);
    this.objectBindings = this.env.objectTranscript
      ? this.objectSession.preload()
      : (this.env.objects?.(this.objectSession) ?? {});
    this.objectSession.initial(this.objectBindings);
    this.script = built.load(group, NAME, this.objectBindings);
    this.grantsByName = built.grants.get(NAME)!;
  }

  // Live adapters for the Capabilities declared in the Session Setup.
  private capabilities(
    setup = this.setup0,
  ): Map<string, CapabilityDef<unknown>> {
    const costs = new Map(
      setup.standard!.map(s => [
        s.capability,
        Object.fromEntries(
          Object.entries(s.costs).map(([name, cost]) => [
            name,
            { ...cost, fuel: cost.fuel ?? 0 },
          ]),
        ),
      ]),
    );
    const console = consoleCapability(
      {
        write: (call, value) => {
          this.writes.set(call.id, value);
        },
        read: call => {
          this.reads.set(call.id, { call });
        },
      },
      costs.get('console')!,
    );
    const capabilities = this.mockCapabilities();
    capabilities.set('console', console);
    const granted = new Set(
      Object.entries(setup.scripts![0]!.grants!).map(
        ([name, g]) => g.capability ?? name,
      ),
    );
    if (granted.has('clock')) {
      capabilities.set('clock', clockCapability(costs.get('clock')!));
    }
    const { calendar, locale } = this.env.builtIns ?? {};
    if (granted.has('calendar') && calendar) {
      capabilities.set(
        'calendar',
        calendarCapability(
          this.answered(calendar, OPERATIONS.calendar!),
          costs.get('calendar')!,
        ) as CapabilityDef<unknown>,
      );
    }
    if (granted.has('locale') && locale) {
      capabilities.set(
        'locale',
        localeCapability(
          this.answered(locale, OPERATIONS.locale!),
          costs.get('locale')!,
        ) as CapabilityDef<unknown>,
      );
    }
    if (granted.has('user')) {
      capabilities.set(
        'user',
        userCapability(this.userHost(), costs.get('user')!),
      );
    }
    if (granted.has('store')) {
      capabilities.set(
        'store',
        storeCapability(
          this.stores,
          costs.get('store')!,
        ) as CapabilityDef<unknown>,
      );
    }
    for (const name of granted) {
      const extension = this.extensions.get(name);
      if (extension) {
        capabilities.set(name, extension);
      }
    }
    return capabilities;
  }

  // A prompt, refused with `user busy` while another waits.
  private ask(call: Call<unknown>, prompt: UserPrompt) {
    if (this.prompts.size) {
      const busy = new ScriptError(
        'user busy',
        'Another prompt is waiting for an answer',
      );
      this.record({
        k: 'answer',
        call: call.id,
        answer: `fail ${map([
          ['code', text(busy.code)],
          ['message', text(busy.message)],
        ]).toString()}`,
      });
      throw busy;
    }
    this.prompts.set(call.id, { call, prompt });
    call.signal.addEventListener('abort', () => this.prompts.delete(call.id));
  }

  // The Session Host's `user`: one prompt at a time, shown by whoever drives
  // the session, and `notify` printed at its `call` record.
  private userHost(): UserImpl {
    return {
      confirm: (call, message) => this.ask(call, { k: 'confirm', message }),
      choose: (call, items, prompt, multiple) =>
        this.ask(call, { k: 'choose', items, prompt, multiple }),
      enter: (call, message, fallback) =>
        this.ask(call, { k: 'enter', message, fallback }),
      notify: (call, message, title) => {
        this.notes.set(call.id, `* ${title ? `${title}: ` : ''}${message}`);
      },
    };
  }

  // A built-in Capability's Host functions, each answer recorded as the `~`
  // line of its call: its value, or `fail` and its error map, with `{}` for
  // a failure that isn't a Script error.
  private answered<T extends object>(
    impl: T,
    operations: readonly string[],
  ): T {
    const wrapped: Record<string, unknown> = {};
    for (const op of operations) {
      const host = (impl as Record<string, (...a: unknown[]) => Value>)[op]!;
      wrapped[op] = (call: { id: string }, ...args: unknown[]) => {
        let value: Value;
        try {
          value = host.call(impl, call, ...args);
        } catch (error) {
          this.record({
            k: 'answer',
            call: call.id,
            answer: `fail ${
              error instanceof ScriptError
                ? map([
                    ['code', text(error.code)],
                    ['message', text(error.message)],
                    ...(error.data.kind === 'map' ? error.data.entries() : []),
                  ]).toString()
                : '{}'
            }`,
          });
          throw error;
        }
        this.record({
          k: 'answer',
          call: call.id,
          answer: value.toString(),
        });
        return value;
      };
    }
    return wrapped as T;
  }

  // What the Library compiler checks a Library's Capability calls against.
  private libraryDeclarations() {
    return operationDeclarations(new Map(Object.entries(this.declarations0)));
  }

  // Each mocked Capability: its Operations take up to eight arguments, give
  // any result and cost nothing, and each call prints a `call` line.
  private mockCapabilities(): Map<string, CapabilityDef<unknown>> {
    const operations = new Map<
      string,
      Record<string, ValueOperation<unknown>>
    >();
    for (const spec of this.setup0.operations ?? []) {
      if (this.extensions.has(spec.capability)) {
        continue;
      }
      const { capability, name: operation, mode } = spec;
      const key = `${capability}.${operation}`;
      const base = {
        args: (spec.args ?? []).map(shapeOf),
        cost: { ...spec.cost, fuel: spec.cost?.fuel ?? 0 },
        ...(spec.command === undefined ? {} : { command: spec.command }),
        ...(spec.labels === undefined ? {} : { labels: spec.labels }),
        ...(spec.ask === undefined ? {} : { ask: spec.ask }),
      };
      const op: ValueOperation<unknown> =
        mode === 'immediate'
          ? {
              ...base,
              mode,
              result: shapeOf(spec.result!),
              do: (call, ...args) => {
                this.mockCalls.set(call.id, { operation: key, args });
                return this.stubs.take(key, call, true);
              },
            }
          : mode === 'suspending'
            ? {
                ...base,
                mode,
                result: shapeOf(spec.result!),
                ...(spec.metering ? { metering: 'read-only' as const } : {}),
                start: (call, ...args) => {
                  this.mockCalls.set(call.id, { operation: key, args });
                  this.pending.set(call.id, call);
                },
              }
            : {
                ...base,
                mode,
                fire: (call, ...args) => {
                  this.mockCalls.set(call.id, { operation: key, args });
                },
              };
      operations.set(capability, {
        ...operations.get(capability),
        [operation]: op,
      });
    }
    return new Map(
      [...operations].map(([name, ops]) => [
        name,
        defineValueCapability<unknown>(name, ops),
      ]),
    );
  }

  // ------------------------------------------------------------- commands

  private command(source: string): string[] {
    const [, name = '', rest = ''] = /^:(\S*)\s*(.*)$/su.exec(source) ?? [];
    switch (name) {
      case 'grant': {
        const w = rest.trim().split(/\s+/u).filter(Boolean);
        return this.grant(w.length === 3 ? w : words(rest, 2));
      }
      case 'mock': {
        const w = rest.trim().split(/\s+/u).filter(Boolean);
        return this.mock(w.length === 3 ? w : words(rest, 2));
      }
      case 'stub':
        this.start();
        return this.stub(rest);
      case 'answer':
      case 'fail':
        this.start();
        return this.settle(name, rest);
      case 'charge':
        this.start();
        return this.charge(words(rest, 2));
      case 'clock':
        this.start();
        return this.clock(rest);
      case 'limits':
        this.start();
        return this.limit(rest);
      case 'cancel':
        this.start();
        return this.cancel(rest);
      case 'fix':
        this.start();
        return this.fix(rest);
      case 'choose':
      case 'unwind':
        return this.recoveryChoice(name, rest);
      case 'save':
        this.start();
        return this.save(words(rest, rest.trim() ? 1 : 0)[0] ?? 'default');
      case 'restore':
        this.start();
        return this.restore(words(rest, rest.trim() ? 1 : 0)[0] ?? 'default');
      case 'library':
        this.start();
        return this.library(rest);
      case 'script':
        this.start();
        return this.addScript(rest);
      case 'export':
        this.start();
        return this.export(words(rest, rest.trim() ? 1 : 0)[0]);
      case 'store':
        return this.store(rest);
      case 'trace':
      case 'untrace':
        return this.observation.trace(name, rest) ?? refuse('bad arguments');
      case 'inspect':
        return this.inspectExpression(rest);
      case 'fuel':
        return this.fuel(rest);
      case 'describe':
      case 'apropos':
        this.start();
        return (name === 'describe' ? describeName : apropos)(
          this.names,
          rest.trim(),
        );
      case 'runs':
      case 'mailbox':
      case 'vars':
        if (rest.trim()) {
          refuse('bad arguments');
        }
        this.start();
        return this.inspected(name);
      default:
        return refuse('unknown command');
    }
  }

  private beforeStart() {
    if (this.group) {
      refuse('session started');
    }
  }

  private grant([name, capability, binding]: string[]): string[] {
    this.beforeStart();
    if (
      !NAME_TEXT.test(name!) ||
      name === 'console' ||
      !(
        this.builtIn(capability!) ||
        this.setup0.operations?.some(m => m.capability === capability)
      ) ||
      (binding !== undefined && !(capability! in DEFAULT_BINDING))
    ) {
      refuse('bad arguments');
    }
    const script = this.setup0.scripts![0]!;
    const standard = this.setup0.standard!;
    const costs =
      capability === 'clock'
        ? { now: { fuel: 0 } }
        : capability === 'store'
          ? STORE_COSTS
          : OPERATIONS[capability!]
            ? free(OPERATIONS[capability!]!)
            : undefined;
    this.setup0 = immutableSetup({
      ...this.setup0,
      scripts: [
        {
          ...script,
          grants: {
            ...script.grants,
            [name!]: {
              capability,
              ops: 'all',
              ...((binding ?? DEFAULT_BINDING[capability!]) === undefined
                ? {}
                : { binding: binding ?? DEFAULT_BINDING[capability!] }),
            },
          },
        },
      ],
      standard:
        costs && !standard.some(s => s.capability === capability)
          ? [...standard, { capability: capability!, costs }]
          : standard,
      operations:
        this.extensions.has(capability!) &&
        !this.setup0.operations!.some(op => op.capability === capability)
          ? [
              ...this.setup0.operations!,
              ...capabilityOperations([this.extensions.get(capability!)!]),
            ]
          : this.setup0.operations,
    });
    return [];
  }

  // `clock`, `store` and `user` are always built in, and `calendar` and `locale`
  // when the environment supplies their Host functions.
  private builtIn(capability: string): boolean {
    return (
      this.extensions.has(capability) ||
      capability === 'clock' ||
      capability === 'store' ||
      capability === 'user' ||
      (capability === 'calendar' && Boolean(this.env.builtIns?.calendar)) ||
      (capability === 'locale' && Boolean(this.env.builtIns?.locale))
    );
  }

  private mock([target, mode, metering]: string[]): string[] {
    // Only a suspending mock may be metered (Metered Operations).
    if (
      metering !== undefined &&
      (metering !== 'read-only' || mode !== 'suspending')
    ) {
      refuse('bad arguments');
    }
    this.beforeStart();
    const [capability, operation, more] = target!.split('.');
    if (
      more !== undefined ||
      !NAME_TEXT.test(capability ?? '') ||
      !NAME_TEXT.test(operation ?? '') ||
      capability === 'console' ||
      BUILT_IN.has(capability!) ||
      this.extensions.has(capability!) ||
      !MODES.has(mode!)
    ) {
      refuse('bad arguments');
    }
    const spec: OperationSpec = {
      capability: capability!,
      name: operation!,
      mode: mode as Mock['mode'],
      args: Array.from({ length: MOCK_ARGUMENTS }, () => ({ optional: 'any' })),
      ...(mode === 'fire-and-forget' ? {} : { result: 'any' }),
      ...(metering ? { metering: 'read-only' as const } : {}),
      cost: { fuel: 0 },
    };
    const operations = this.setup0.operations!;
    const i = operations.findIndex(
      m => m.capability === capability && m.name === operation,
    );
    const script = this.setup0.scripts![0]!;
    this.setup0 = immutableSetup({
      ...this.setup0,
      operations:
        i < 0
          ? [...operations, spec]
          : operations.map((m, at) => (at === i ? spec : m)),
      scripts: [
        {
          ...script,
          grants: {
            ...script.grants,
            [capability!]: { capability, ops: 'all' },
          },
        },
      ],
    });
    return [];
  }

  private stub(rest: string): string[] {
    const [target = '', after = ''] = split(rest);
    const mock = this.setup0.operations?.find(
      m => `${m.capability}.${m.name}` === target,
    );
    if (mock?.mode !== 'immediate' || this.extensions.has(mock.capability)) {
      refuse('bad arguments');
    }
    const [word, error] = split(after);
    const stub: Stub =
      word === 'fail'
        ? { charge: 0, error: errorMap(error!) }
        : { charge: 0, value: display(after) };
    this.stubs.add(target, stub);
    this.env.trace?.(stubLine(target, stub));
    return [];
  }

  private settle(how: 'answer' | 'fail', rest: string): string[] {
    const [id = '', value = ''] = split(rest);
    const call = this.pending.get(id);
    const settled =
      how === 'answer' ? display(value) : hostFailure(errorMap(value));
    if (!call || call.signal.aborted) {
      return refuse('no such call');
    }
    this.pending.delete(id);
    if (settled instanceof Error) {
      call.fail(settled);
    } else {
      call.answer(settled);
    }
    return this.pump();
  }

  // Queues a charge request for a pending mock call, then pumps, as `:answer`
  // does; the Trace records the request and its outcome.
  private charge([id, amount]: string[]): string[] {
    if (
      !/^(0|[1-9]\d*)$/u.test(amount!) ||
      !Number.isSafeInteger(Number(amount))
    ) {
      return refuse('bad arguments');
    }
    const call = this.pending.get(id!);
    if (!call || call.signal.aborted) {
      return refuse('no such call');
    }
    try {
      call.requestCharge(Number(amount));
    } catch (error) {
      return refuse((error as HostError).code);
    }
    return this.pump();
  }

  // ------------------------------------------------------------- names

  private isHandler(name: string): boolean {
    return (
      this.implicit.has(name) ||
      this.declarations.some(
        d => d.kind === 'handler' && d.names[0]?.split(':')[0] === name,
      )
    );
  }

  private has(name: string): boolean {
    return (
      Object.hasOwn(this.objectBindings, name) ||
      this.implicit.has(name) ||
      this.declarations.some(d => d.names.includes(name))
    );
  }

  private sessionSource(declarations: readonly Declaration[]): string {
    return declarations.map(d => `${d.source}\n`).join('');
  }

  // ------------------------------------------------------------- declarations

  private declare(source: string): string[] {
    const decl = describe(source);
    if (!decl.names.some(n => this.has(n))) {
      try {
        this.script!.extend(source);
      } catch (error) {
        return this.refused(error, { line: 0, col: 0 });
      }
      this.declarations.push({
        ...decl,
        unit: `${NAME}+${this.units++}`,
        unitLine: 1,
      });
      return [];
    }
    if (
      decl.kind === 'variable' &&
      this.declarations.some(
        d => d.kind === 'variable' && d.names[0] === decl.names[0],
      )
    ) {
      return this.redeclareVariable(source, decl);
    }
    return this.redefine(decl);
  }

  // `script variable x = e` for an `x` the Script has: the initialiser
  // changes in the session source, and `put e into x` runs as an Entry.
  private redeclareVariable(source: string, decl: Declaration): string[] {
    const name = decl.names[0]!;
    const tree = parseSource(source).tree!;
    const declaration = nodes(tree)[0]!;
    const init = nodes(declaration).find(n => n.rule === 'Expression');
    const statement = init
      ? `put ${source.slice(init.start, init.end)} into ${name}`
      : `put nothing into ${name}`;
    const index = this.declarations.findIndex(
      d => d.kind === 'variable' && d.names[0] === name,
    );
    const before = this.declarations;
    this.declarations = before.map((d, i) =>
      i === index ? { ...decl, unit: d.unit, unitLine: d.unitLine } : d,
    );
    const { loaded, out } = this.run(statement, false);
    if (!loaded) {
      this.declarations = before;
    }
    return out;
  }

  private redefine(decl: Declaration): string[] {
    const next = placed(this.declarations, decl);
    const start = next.indexOf(decl);
    const line = next
      .slice(0, start)
      .reduce((n, d) => n + lineCount(d.source), 0);
    try {
      return this.reloadFrom(next);
    } catch (error) {
      return this.refused(error, { line, col: 0 }, lineCount(decl.source));
    }
  }

  // Reloads the Script from `next` as the session source, carrying its
  // Script Variables over. Throws as the Reload does, changing nothing.
  private reloadFrom(
    next: Declaration[],
    keepMailbox = false,
    entry?: string,
  ): string[] {
    const handler = entry && this.entryHandlers.get(entry);
    const reports = this.script!.reload(
      this.sessionSource(next) + (handler ?? ''),
      'carry variables',
      { keepMailbox },
    );
    if (terminalEffects(reports)) {
      this.deadline = undefined;
      return this.discarded(reports);
    }
    let at = 1;
    this.declarations = next.map(d => {
      const placed = { ...d, unit: NAME, unitLine: at };
      at += lineCount(d.source);
      return placed;
    });
    this.implicit.clear();
    this.entryHandlers.clear();
    if (handler) {
      this.implicit.add(entry!);
      this.entryHandlers.set(entry!, handler);
    }
    this.placements.clear();
    this.units = 1;
    // The Reload discarded every Run, and every deadline with them.
    this.deadline = undefined;
    return this.discarded(reports);
  }

  // `:fix <run> <path>`, or as a Transcript records it, the declarations on
  // the lines after `:fix <run>`: Fix and Continue (ADR 0072).
  private fix(rest: string): string[] {
    const newline = rest.indexOf('\n');
    const head = newline < 0 ? rest : rest.slice(0, newline);
    const [run, path, more] = head.trim().split(/\s+/u);
    if (!run || more !== undefined || newline < 0 === (path === undefined)) {
      refuse('bad arguments');
    }
    let source: string;
    if (newline >= 0) {
      source = `${rest.slice(newline + 1)}\n`;
    } else {
      try {
        source = librarySource(this.env.readFile!(path!));
      } catch {
        return refuse('bad arguments');
      }
      // A Transcript records the declarations in place of the path.
      this.recording = `:fix ${run}\n${source.slice(0, -1)}`;
    }
    const parsed = parseSource(source);
    if (parsed.error) {
      const t = parsed.error.tok;
      return [`! ${parsed.error.code} at ${t.line}:${t.col}`];
    }
    const declarations = fixDeclarations(source, parsed.tree!);
    if (!declarations.length) {
      refuse('bad arguments');
    }
    // At a pause, the debugger knows the paused Run before the Host does, and
    // it may be an Entry's, whose implicit Handler the Reload keeps.
    let entry: string | undefined;
    const controller = this.state.k === 'paused' ? this.controller! : null;
    if (controller) {
      const paused = controller
        .snapshot()
        .scripts.find(s => s.name === NAME)!
        .runs.find(r => r.id === run);
      if (!paused) {
        refuse('no such run');
      }
      if (controller.current!.run !== run) {
        throw new Error(
          `At a pause, :fix rewinds only ${controller.current!.run}`,
        );
      }
      if (!paused!.rewindable) {
        refuse('not rewindable');
      }
      entry = paused!.handler;
    } else if (!this.lastSeg.has(run!)) {
      refuse('no such run');
    }
    this.script!.rewindRun(run!);
    // An Entry's message runs again in the foreground. At a pause, the
    // landing Pump's records name its Run.
    const held = this.foreground;
    let out: string[];
    if (controller) {
      // The Rewind lands at the paused instruction, which no Transcript can
      // replay.
      this.endTranscript();
      const landed = controller.resume();
      this.rewound = landed.state === 'rewound';
      out = [...this.pumped(landed), ...this.notifications()];
    } else {
      out = this.pump();
    }
    if (!this.rewound) {
      return [...out, '! not rewindable'];
    }
    this.lastSeg.delete(run!);
    if (held && held.run === run) {
      this.foreground = { delivery: held.delivery };
    }
    out.push(`! rewound ${run}`);
    const next = declarations.reduce(placed, this.declarations);
    try {
      out.push(...this.reloadFrom(next, true, entry));
    } catch (error) {
      // The message runs again on the code it had.
      out.push(...this.refused(error, { line: 0, col: 0 }, 0));
    }
    if (controller) {
      controller.pauseAtNextStart(NAME);
    }
    return [...out, ...this.pump()];
  }

  // `:choose <name>(<arg>, …)` or `:unwind`: a Debugger Choice at a Recovery
  // Pause (ADR 0196). A refused choice keeps the pause.
  private recoveryChoice(name: string, rest: string): string[] {
    const controller = this.state.k === 'paused' ? this.controller : null;
    if (controller?.current?.reason !== 'recoveryPause') {
      return refuse('no recovery pause');
    }
    let result;
    if (name === 'unwind') {
      if (rest.trim()) {
        refuse('bad arguments');
      }
      result = controller.unwind();
    } else {
      const offer = offerCall(rest) ?? refuse('bad arguments');
      result = controller.chooseOffer(offer.name, offer.args);
      if ('refused' in result) {
        return [`! choice refused: ${result.refused}`];
      }
    }
    // A Session Transcript never holds a Debugger Choice.
    this.endTranscript();
    if (controller.isPaused) {
      return this.pauseLines();
    }
    const out = [...this.pumped(result), ...this.notifications()];
    return this.state.k !== 'paused' && this.controls!.queuedInputs()
      ? [...out, ...this.pump()]
      : out;
  }

  // What the session does from here is outside its Transcript, which ends
  // before the Host call whose Pump paused; the console goes on.
  private endTranscript() {
    if (this.transcriptEnd === null) {
      this.transcriptEnd = this.callStart;
      this.env.transcriptEnds?.(this.recordedItems.length - this.callStart);
    }
    this.unrecorded = false;
  }

  // At a Recovery Pause, the Error and the offers a Debugger Choice may take;
  // nothing at any other pause.
  private pauseLines(): string[] {
    const pause = this.controller?.current;
    if (pause?.reason !== 'recoveryPause' || !pause.recovery) {
      return [];
    }
    const foreground = this.foreground;
    const own =
      foreground !== null &&
      (foreground.run === pause.run ||
        (foreground.run === undefined &&
          pause.delivery === foreground.delivery));
    const prefix = own ? '' : `[${pause.run}] `;
    return recoveryPauseLines(pause.recovery, pause, at => this.where(at)).map(
      line => prefix + line,
    );
  }

  private clock(rest: string): string[] {
    const [word = '', arg = ''] = split(rest);
    if (word === '') {
      return [
        this.virtual === null
          ? `real${this.lastClock === null ? '' : ` ${formatInstant(this.lastClock)}`}`
          : `virtual ${formatInstant(this.virtual)}`,
      ];
    }
    if (word === 'real' && !arg) {
      this.virtual = null;
      return [];
    }
    if (word === 'virtual') {
      let at: bigint;
      try {
        at = arg ? parseInstant(arg) : (this.lastClock ?? this.env.now());
        // A Transcript always records the instant.
        this.recording = `:clock virtual ${formatInstant(at)}`;
      } catch {
        return refuse('bad arguments');
      }
      if (this.lastClock !== null && at < this.lastClock) {
        refuse('clock backwards');
      }
      this.virtual = at;
      return [];
    }
    if (word === 'advance') {
      if (this.virtual === null) {
        refuse('clock is real');
      }
      let us: bigint;
      let negative: boolean;
      try {
        const duration = display(arg);
        us = waitUs(duration);
        // The sign is the duration's own, before it rounds to microseconds.
        const amount = duration.asQuantityRef()!.number.toString();
        negative =
          amount.startsWith('-') && /[1-9]/.test(amount.split('e')[0]!);
      } catch {
        return refuse('bad arguments');
      }
      if (negative) {
        refuse('bad arguments');
      }
      this.virtual! += us;
      return this.pump();
    }
    return refuse('bad arguments');
  }

  private limit(rest: string): string[] {
    const w = rest.trim().split(/\s+/u).filter(Boolean);
    if (!w.length) {
      return OVERRIDABLE.map(
        name => `${name} ${this.limits[name] ?? defaultLimits[name]}`,
      );
    }
    if (w.length === 1 && w[0] === 'reset') {
      this.limits = {};
      return [];
    }
    const [name, value] = w as [(typeof OVERRIDABLE)[number], string];
    if (
      w.length !== 2 ||
      !OVERRIDABLE.includes(name) ||
      !/^\d+$/u.test(value)
    ) {
      refuse('bad arguments');
    }
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n > defaultLimits[name]) {
      refuse('invalid value');
    }
    this.limits = { ...this.limits, [name]: n };
    return [];
  }

  private cancel(rest: string): string[] {
    const named = words(rest, rest.trim() ? 1 : 0)[0];
    const run = named ?? this.latest?.run;
    if (!run || !this.lastSeg.has(run)) {
      refuse('no such run');
    }
    this.script!.cancelRun(run!);
    return this.pump();
  }

  // `:fuel` lists every measurement, or measures one statement or expression.
  private fuel(rest: string): string[] {
    if (!rest.trim()) {
      return this.observation.rows();
    }
    if (rest.startsWith(':')) {
      refuse('bad arguments');
    }
    this.start();
    const parsed = parseEntry(rest, name => this.isHandler(name));
    if (parsed.error) {
      const t = parsed.error.tok;
      return [`! ${parsed.error.code} at ${t.line}:${t.col}`];
    }
    if (
      !documentable(parsed.tree, parsed.kind) ||
      (parsed.kind !== 'statement' && parsed.kind !== 'expression')
    ) {
      refuse('bad arguments');
    }
    this.measuring = true;
    try {
      return this.run(rest.replace(/\n+$/, ''), parsed.kind === 'expression')
        .out;
    } finally {
      this.measuring = false;
    }
  }

  // ------------------------------------------------------------- saving

  private save(name: string): string[] {
    const checkpoint = this.stores.router.save(this.group!);
    this.saves.set(name, {
      checkpoint,
      declarations: [...this.declarations],
      implicit: new Set(this.implicit),
      lastEntry: this.lastEntry,
      units: this.units,
      unitDocs: new Map(this.unitDocs),
      placements: new Map(this.placements),
      expressions: new Set(this.expressions),
      inspections: new Set(this.inspections),
      lastSeg: new Map(this.lastSeg),
      latest: this.latest && { ...this.latest },
      limits: { ...this.limits },
      virtual: this.virtual,
      lastClock: this.lastClock,
      deadline: this.deadline,
      stubs: this.stubs.clone(),
      observation: this.observation.clone(),
    });
    return [`saved ${name}`];
  }

  // The session's Group is replaced by one restored with RejectMismatch,
  // through the router, which registers its watches again; every pending
  // call is adopted. A Session Store changed since the save sends each
  // watch on it a marker, which the Session Host pumps for.
  private restore(name: string): string[] {
    const saved = this.saves.get(name);
    if (!saved) {
      return refuse('no such save');
    }
    this.recorded();
    let restored: ReturnType<NotificationRouter['restore']>;
    const port = this.objectSession!.port(e => this.events.push(e));
    this.notified = false;
    try {
      restored = this.stores.router.restore({ restore }, saved.checkpoint, {
        name: NAME,
        session: port,
        trace: line => this.env.trace?.(line),
        libraries: [...this.libraries.values()].map(l => l.library),
        grants: (_, grant) => this.grantsByName[grant],
        resolve: (kind, id) =>
          this.objectSession!.resolve(kind, id, this.env.resolveObject),
        onMismatch: 'reject',
      });
    } catch (error) {
      if (error instanceof HostError) {
        return refuse(error.code);
      }
      throw error;
    }
    const { group, result } = restored;
    this.stores.router.detach(this.group!);
    this.group = group;
    this.controls = port.controls!;
    this.objectSession!.restored();
    this.objectSession!.attach(group, port);
    this.objectSession!.reports(result.reports);
    this.controller = null;
    this.script = group.script(NAME)!;
    this.declarations = [...saved.declarations];
    this.implicit = new Set(saved.implicit);
    this.lastEntry = saved.lastEntry;
    this.units = saved.units;
    this.unitDocs = new Map(saved.unitDocs);
    this.placements = new Map(saved.placements);
    this.expressions = new Set(saved.expressions);
    this.inspections = new Set(saved.inspections);
    this.lastSeg = new Map(saved.lastSeg);
    this.latest = saved.latest && { ...saved.latest };
    this.limits = { ...saved.limits };
    this.virtual = saved.virtual;
    this.lastClock = saved.lastClock;
    this.deadline = saved.deadline;
    this.stubs = saved.stubs.clone();
    // Work still pending in the replaced timeline is abandoned, not counted.
    const abandoned = this.observation.pending();
    this.observation = saved.observation.clone();
    this.observation.observe(result.reports);
    this.foreground = null;
    this.state = { k: 'prompt' };
    this.writes.clear();
    this.reads.clear();
    this.prompts.clear();
    this.notes.clear();
    this.pending.clear();
    this.mockCalls.clear();
    for (const call of result.pending) {
      const adopted = group.settle(call.id, { adopt: true })!;
      const run = call.id.slice(0, call.id.lastIndexOf('.'));
      if (call.grant === 'console') {
        this.reads.set(call.id, { call: adopted, run });
      } else if (call.operation.capability === 'user') {
        this.prompts.set(call.id, {
          call: adopted,
          prompt: promptOf(call.operation.operation, call.args),
          run,
        });
        adopted.signal.addEventListener('abort', () =>
          this.prompts.delete(call.id),
        );
      } else {
        this.pending.set(call.id, adopted);
      }
    }
    for (const run of result.discardedRuns) {
      this.lastSeg.delete(run);
    }
    return [
      `restored ${name}`,
      ...result.discardedRuns.map(run => `! discarded ${run}`),
      ...abandoned.map(entry => `fuel abandoned ${text(entry).toString()}`),
      ...this.notifiedPump(),
    ];
  }

  // ------------------------------------------------------------- libraries

  // `:library add <name> <path>`, or as a Transcript records it, the
  // Library's source on the lines after `:library add <name>`.
  private library(rest: string): string[] {
    const newline = rest.indexOf('\n');
    const head = newline < 0 ? rest : rest.slice(0, newline);
    const [how, name, path, more] = head.trim().split(/\s+/u);
    if (
      (how !== 'add' && how !== 'replace') ||
      !NAME_TEXT.test(name ?? '') ||
      more !== undefined ||
      newline < 0 === (path === undefined)
    ) {
      refuse('bad arguments');
    }
    let source: string;
    if (newline >= 0) {
      source = `${rest.slice(newline + 1)}\n`;
    } else {
      try {
        source = librarySource(this.env.readFile!(path!));
      } catch {
        return refuse('bad arguments');
      }
      // A Transcript records the Library's source in place of its path.
      this.recording = `:library ${how} ${name}\n${source.slice(0, -1)}`;
    }
    // Known here, so neither reaches the Core.
    const held = this.libraries.get(name!);
    if (how === 'add' && held) {
      refuse('name reused');
    }
    if (how === 'replace' && !held) {
      refuse('library mismatch');
    }
    let library: Library;
    try {
      library = compileLibrary(
        { name: name!, version: LIBRARY_VERSION, source },
        [...this.libraries.values()]
          .filter(l => l.library.name !== name)
          .map(l => l.library),
        this.libraryDeclarations(),
      );
    } catch (error) {
      if (error instanceof LoadError) {
        return error.diagnostics.map(
          d => `! ${d.code} at ${d.unit}:${d.line}:${d.col}`,
        );
      }
      throw error;
    }
    let reports: Report[] = [];
    try {
      if (how === 'add') {
        this.group!.addLibrary(library);
      } else {
        reports = this.group!.replaceLibrary(library, 'carry variables');
      }
    } catch (error) {
      return this.refused(error, { line: 0, col: 0 });
    }
    if (terminalEffects(reports)) {
      this.deadline = undefined;
      return this.discarded(reports);
    }
    if (how === 'replace') {
      // The replace recompiled every Library that imports this one, so the
      // Group's Libraries are the ones a restore needs (chapter 10).
      this.libraries.clear();
      for (const held of this.group!.libraries()) {
        this.libraries.set(held.name, { library: held });
      }
    } else {
      this.libraries.set(name!, { library });
    }
    if (how === 'add') {
      this.setup0 = immutableSetup({
        ...this.setup0,
        libraries: [
          ...this.setup0.libraries!,
          {
            name: name!,
            version: LIBRARY_VERSION,
            source: '(inline)',
            text: source,
          },
        ],
      });
    }
    return this.discarded(reports);
  }

  // ------------------------------------------------------------- scripts

  // `:script add <name> <path>`, or as a Transcript records it, the Script's
  // source on the lines after `:script add <name>` (ADR 0170). The Script
  // joins the session's Group with the Session Script's Grants, owning no
  // Host Object, and Entries reach it only by message.
  private addScript(rest: string): string[] {
    const newline = rest.indexOf('\n');
    const head = newline < 0 ? rest : rest.slice(0, newline);
    const [how, name, path, more] = head.trim().split(/\s+/u);
    if (
      how !== 'add' ||
      !NAME_TEXT.test(name ?? '') ||
      more !== undefined ||
      newline < 0 === (path === undefined)
    ) {
      refuse('bad arguments');
    }
    let source: string;
    if (newline >= 0) {
      source = `${rest.slice(newline + 1)}\n`;
    } else {
      try {
        source = librarySource(this.env.readFile!(path!));
      } catch {
        return refuse('bad arguments');
      }
      // A Transcript records the Script's source in place of its path.
      this.recording = `:script add ${name}\n${source.slice(0, -1)}`;
    }
    if (name === NAME || this.group!.script(name!)) {
      refuse('name reused');
    }
    // The Setup names it too, so a Trace's `load` replays it,
    // even one that doesn't load.
    const session = this.setup0.scripts![0]!;
    this.setup0 = immutableSetup({
      ...this.setup0,
      scripts: [
        ...this.setup0.scripts!,
        {
          name: name!,
          source: '(inline)',
          text: source,
          grants: session.grants,
          grantsAsUsed: true,
        },
      ],
    });
    try {
      this.group!.load({
        name: name!,
        source,
        grants: this.grantsByName,
        grantsAsUsed: true,
        objects: this.objectBindings,
      });
    } catch (error) {
      if (error instanceof LoadError) {
        return error.diagnostics.map(
          d => `! ${d.code} at ${d.unit}:${d.line}:${d.col}`,
        );
      }
      return this.refused(error, { line: 0, col: 0 });
    }
    return this.pump();
  }

  // ------------------------------------------------------------- stores

  // `:store`'s four forms, each naming a Session Store, `default` if none.
  // `:store load <path>` reads the file, and a Transcript records its
  // contents on the lines after `:store load`, as for `:library`.
  private store(rest: string): string[] {
    const newline = rest.indexOf('\n');
    const head = newline < 0 ? rest : rest.slice(0, newline);
    const w = head.trim().split(/\s+/u).filter(Boolean);
    const [form] = w;
    if (form === 'load') {
      const inline = newline >= 0;
      if (w.length > (inline ? 2 : 3) || (!inline && w.length < 2)) {
        refuse('bad arguments');
      }
      const name = (inline ? w[1] : w[2]) ?? 'default';
      let contents: string;
      if (inline) {
        contents = rest.slice(newline + 1);
      } else {
        try {
          contents = this.env.readStoreFile!(w[1]!);
        } catch {
          return refuse('bad arguments');
        }
        this.recording = `:store load${w[2] ? ` ${w[2]}` : ''}\n${contents.replace(/\n$/u, '')}`;
      }
      try {
        this.notified = false;
        this.stores.replace(name, decodeContents(contents));
        return [
          `loaded ${this.stores.entries(name).length} keys`,
          ...this.notifiedPump(),
        ];
      } catch (error) {
        if (error instanceof HostError || error instanceof StoreContentsError) {
          return refuse('bad arguments');
        }
        throw error;
      }
    }
    if (newline >= 0) {
      refuse('bad arguments');
    }
    if (form === 'save') {
      if (w.length < 2 || w.length > 3 || !this.env.writeStoreFile) {
        refuse('bad arguments');
      }
      this.env.writeStoreFile!(
        w[1]!,
        encodeContents(this.stores.entries(w[2] ?? 'default')),
      );
      return [`wrote ${w[1]}`];
    }
    if (form === 'clear') {
      if (w.length > 2) {
        refuse('bad arguments');
      }
      const name = w[1] ?? 'default';
      this.notified = false;
      this.stores.clear(name);
      return [`cleared ${name}`, ...this.notifiedPump()];
    }
    if (w.length > 1) {
      refuse('bad arguments');
    }
    return this.stores
      .entries(form ?? 'default')
      .map(([key, value]) => `${text(key).toString()} = ${value.toString()}`);
  }

  private export(directory: string | undefined): string[] {
    if (directory === undefined) {
      return lines(this.source).slice(0, -1);
    }
    if (!this.env.writeFile) {
      refuse('bad arguments');
    }
    const files: [string, string][] = [
      ['session.talk', this.source],
      ...[...this.libraries].map(
        ([name, l]) => [`${name}.talk`, l.library.source] as [string, string],
      ),
    ];
    for (const [file, text] of files) {
      this.env.writeFile!(directory, file, text);
    }
    return files.map(([file]) => `wrote ${file}`);
  }

  // `:runs`, `:mailbox` and `:vars` render `Inspect()`, the Host Input `vars`.
  private inspected(what: 'runs' | 'mailbox' | 'vars'): string[] {
    const scripts = this.inspect()!.scripts;
    const script = scripts.find(s => s.name === NAME)!;
    // `:runs` and `:mailbox` cover every Script in the Group, the Session
    // Script's first, and `:vars` the Session Script's only (ADR 0170).
    const all = [script, ...scripts.filter(s => s !== script)];
    if (what === 'vars') {
      return script.vars.map(
        ([name, value]) => `${name} = ${value.toString()}`,
      );
    }
    if (what === 'mailbox') {
      return all
        .flatMap(s => s.mailbox)
        .map(
          m =>
            `${m.delivery ?? m.from} ${m.message.name} ${listValues(m.message.args ?? []).toString()}`,
        );
    }
    return all
      .flatMap(s => s.runs)
      .map(r =>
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
        ].join(' '),
      );
  }

  private discarded(reports: readonly Report[]): string[] {
    this.objectSession?.reports(reports);
    this.observation.observe(reports);
    const out: string[] = [];
    for (const r of reports) {
      if (r.kind === 'effect failure') {
        out.push(this.prefix(r.run) + effectFailureText(r));
      }
      if (r.kind === 'stop') {
        if (r.reason === 'effect state unknown') {
          out.push('! effect state unknown');
        }
        for (const run of r.discardedRuns) {
          out.push(`! discarded ${run}`);
          this.lastSeg.delete(run);
          if (this.foreground?.run === run) {
            this.foreground = null;
            this.state = { k: 'prompt' };
          }
        }
      }
    }
    return out;
  }

  // A rejected Entry: each diagnostic in the Entry's own lines, where it
  // falls in them, and a refused one's Host error code.
  private refused(error: unknown, at: Placement, length = Infinity): string[] {
    if (error instanceof LoadError) {
      return error.diagnostics.map(
        d => `! ${d.code} at ${where(d, at, length)}`,
      );
    }
    if (error instanceof HostError) {
      return [`! ${error.code}`];
    }
    throw error;
  }

  private inspectExpression(source: string): string[] {
    const parsed = parseEntry(source, name => this.isHandler(name));
    if (parsed.error) {
      if (parsed.error.trailingEntry) {
        return refuse('bad arguments');
      }
      return [
        `! ${parsed.error.code} at ${parsed.error.tok.line}:${parsed.error.tok.col}`,
      ];
    }
    if (
      parsed.kind !== 'expression' ||
      !documentable(parsed.tree, parsed.kind)
    ) {
      refuse('bad arguments');
    }
    this.start();
    this.inspecting = true;
    try {
      return this.run(source.replace(/\n+$/, ''), true).out;
    } finally {
      this.inspecting = false;
    }
  }

  private readProperties(value: Value): string[] {
    const identifiers = [...new Set(inspectReader.match(/\bentry0\w*/g))];
    let n = this.lastEntry + 1;
    while (
      identifiers.some(
        id =>
          this.has(id.replace('entry0', `entry${n}`)) ||
          this.isHandler(id.replace('entry0', `entry${n}`)),
      )
    ) {
      n++;
    }
    const handler = `entry${n}`;
    const source = inspectReader.replaceAll(/\bentry0\w*/g, id =>
      id.replace('entry0', handler),
    );
    try {
      this.script!.extend(source);
    } catch (error) {
      return this.refused(error, { line: 0, col: 0 });
    }
    this.lastEntry = n;
    this.implicit.add(handler);
    this.units++;
    const { id } = this.script!.request({
      name: `${handler}:to:`,
      args: [value, listValues(propertyNames(value).map(text))],
      ...(Object.keys(this.limits).length ? { limits: this.limits } : {}),
    });
    this.foreground = { delivery: id };
    this.latest = { delivery: id };
    return this.pump();
  }

  // ------------------------------------------------------------- statements

  private run(
    source: string,
    expression: boolean,
  ): { loaded: boolean; out: string[] } {
    let n = this.lastEntry + 1;
    while (this.has(`entry${n}`)) {
      n++;
    }
    const handler = `entry${n}`;
    const bound = this.implicitVariables(source, handler);
    const body = lines(source);
    if (expression) {
      body[0] = `return ${body[0]}`;
    }
    const unit = [
      ...bound.map(v => `script variable ${v}`),
      `on ${handler}`,
      ...body,
      `end ${handler}`,
    ]
      .map(l => `${l}\n`)
      .join('');
    const placement = {
      line: bound.length + 1,
      col: expression ? 'return '.length : 0,
    };
    try {
      this.script!.extend(unit);
    } catch (error) {
      return {
        loaded: false,
        out: this.refused(error, placement, body.length),
      };
    }
    this.lastEntry = n;
    this.implicit.add(handler);
    this.entryHandlers.set(
      handler,
      unit.split('\n').slice(bound.length).join('\n'),
    );
    const extension = `${NAME}+${this.units++}`;
    this.placements.set(extension, placement);
    for (const [i, v] of bound.entries()) {
      this.declarations.push({
        kind: 'variable',
        names: [v],
        source: `script variable ${v}`,
        unit: extension,
        unitLine: i + 1,
      });
    }
    const { id } = this.script!.request({
      name: handler,
      ...(Object.keys(this.limits).length ? { limits: this.limits } : {}),
    });
    this.foreground = { delivery: id };
    this.latest = { delivery: id };
    if (this.measuring) {
      this.observation.measure(n, id);
    }
    if (this.inspecting) {
      this.inspections.add(id);
    }
    if (expression) {
      this.expressions.add(id);
    }
    return { loaded: true, out: this.pump() };
  }

  // Each name the Entry puts into, or binds with a Capture, outside its
  // Lambdas, that the Script doesn't have, in the order it first binds them.
  // A pattern's names stay the Run's locals, since a pattern may not bind a
  // Script Variable.
  private implicitVariables(source: string, handler: string): string[] {
    const probe = `${this.source}on ${handler}\n${source}\nend ${handler}\n`;
    const checked = checkSource(probe);
    if (!checked.tree) {
      return [];
    }
    const scope = checked.tree.scopes
      .filter(s => s.kind === 'handler' && s.parent === 0)
      .at(-1);
    const sites = new Map<number, { first: number; pattern: boolean }>();
    const pending: SemanticElement[] = [checked.tree.root];
    while (pending.length) {
      const e = pending.pop()!;
      if (e.kind === 'node') {
        pending.push(...e.children);
      } else if (
        e.kind === 'name' &&
        e.binding?.kind === 'local' &&
        e.binding.scope === scope?.id
      ) {
        const site = sites.get(e.binding.id) ?? {
          first: Infinity,
          pattern: false,
        };
        if (e.role === 'binding') {
          site.pattern = true;
        } else if (e.role === 'write' || e.role === 'capture') {
          site.first = Math.min(site.first, e.span.start);
        }
        sites.set(e.binding.id, site);
      }
    }
    return (scope?.bindings ?? [])
      .filter(b => {
        const site = sites.get(b.id);
        return (
          site && !site.pattern && site.first < Infinity && !this.has(b.name)
        );
      })
      .sort((a, b) => sites.get(a.id)!.first - sites.get(b.id)!.first)
      .map(b => b.name);
  }

  // ------------------------------------------------------------- pumping

  // A Pump at the Clock's next reading, and the Pumps for the Notifications
  // it leaves queued.
  private pump(): string[] {
    this.recorded();
    const reading = this.virtual ?? this.env.now();
    if (this.virtual === null) {
      this.record({ k: 'clock', at: reading });
    }
    const now =
      this.lastClock !== null && reading < this.lastClock
        ? this.lastClock
        : reading;
    this.lastClock = now;
    return [...this.pumpAt(now), ...this.notifications()];
  }

  private pumpAt(now: bigint): string[] {
    this.events = [];
    this.notified = false;
    const result = this.group!.pump(now);
    this.rewound = result.state === 'rewound';
    if (this.controller?.isPaused) {
      this.state = { k: 'paused' };
      return this.pauseLines();
    }
    return this.pumped(result);
  }

  // After a Pump that leaves a Notification queued, the Session Host pumps
  // again at the same Clock reading, until a Pump leaves none (Store
  // Notifications, The Session Host). A Handler whose own write always
  // changes a key it watches never lets the session settle.
  private notifications(): string[] {
    const out: string[] = [];
    while (
      this.notified &&
      this.state.k !== 'paused' &&
      this.controls!.queuedInputs()
    ) {
      out.push(...this.pumpAt(this.lastClock!));
    }
    return out;
  }

  // A Host change to a Session Store that queued a Notification is pumped for.
  private notifiedPump(): string[] {
    return this.notified && this.group ? this.pump() : [];
  }

  // A completed Pump's lines. The router first retries the Notifications it
  // holds for the Group.
  private pumped(result: PumpResult): string[] {
    this.stores.router.pumped(this.group!);
    this.deadline = result.nextDeadline;
    this.objectSession?.reports(result.reports);
    const out = this.print(result.reports);
    this.settleForeground();
    if (this.reader) {
      const value = this.reader;
      this.reader = null;
      out.push(...this.readProperties(value));
    }
    return out;
  }

  private print(reports: readonly Report[]): string[] {
    const ends = new Map<string, Extract<Report, { kind: 'run end' }>>();
    for (const r of reports) {
      if (r.kind === 'run end' && r.run) {
        ends.set(r.run, r);
      }
    }
    // A Run's calls come before the record of the stretch that made them.
    for (const e of this.events) {
      if (e.k === 'seg' && e.delivery) {
        if (this.foreground?.delivery === e.delivery) {
          this.foreground.run = e.run;
        }
        if (this.latest?.delivery === e.delivery) {
          this.latest.run = e.run;
        }
      }
    }
    const out: string[] = [];
    const errors = new Map<string, string>();
    for (const report of reports) {
      if (report.kind === 'effect failure') {
        out.push(this.prefix(report.run) + effectFailureText(report));
      } else if (
        report.kind === 'stop' &&
        report.reason === 'effect state unknown'
      ) {
        out.push('! effect state unknown');
      }
    }
    for (const e of this.events) {
      if (e.k === 'seg') {
        this.lastSeg.set(e.run, e);
      } else if (e.k === 'call') {
        const mock = this.mockCalls.get(e.call);
        if (mock) {
          this.mockCalls.delete(e.call);
          out.push(
            `${this.prefix(e.run)}call ${e.call} ${mock.operation} ${listValues(mock.args).toString()}`,
          );
        }
        const written = this.writes.get(e.call);
        if (written) {
          this.writes.delete(e.call);
          out.push(
            ...lines(textForm(written)).map(l => this.prefix(e.run) + l),
          );
        }
        const note = this.notes.get(e.call);
        if (note !== undefined) {
          this.notes.delete(e.call);
          out.push(...lines(note).map(l => this.prefix(e.run) + l));
        }
        const read = this.reads.get(e.call);
        if (read) {
          read.run = e.run;
        }
        const prompt = this.prompts.get(e.call);
        if (prompt) {
          prompt.run = e.run;
        }
      } else if (e.k === 'unhandled') {
        out.push(
          `${e.run ? this.prefix(e.run) : ''}! unhandled ${e.message} ${listValues(e.args).toString()}`,
        );
      } else {
        this.lastSeg.delete(e.run);
        const line = this.ended(e, ends.get(e.run), errors);
        if (line !== null) {
          out.push(...line.split('\n').map(l => this.prefix(e.run) + l));
        }
        if (e.delivery) {
          this.inspections.delete(e.delivery);
          this.expressions.delete(e.delivery);
        }
      }
    }
    this.observation.observe(reports, errors);
    return out;
  }

  private ended(
    e: Extract<RunEvent, { k: 'run' }>,
    report: Extract<Report, { kind: 'run end' }> | undefined,
    errors: Map<string, string>,
  ): string | null {
    switch (e.outcome) {
      case 'completed':
        if (e.delivery && this.inspections.has(e.delivery)) {
          const value = report?.result;
          if (value) {
            if (value.kind === 'object') {
              this.reader = value;
            }
            this.env.result?.(e.run, value);
            return valueRows(value, this.unitDocs).join('\n');
          }
        }
        if (e.delivery && this.expressions.has(e.delivery)) {
          const value = report?.result ?? nothing;
          this.env.result?.(e.run, value);
          return value.toString();
        }
        return null;
      case 'errored': {
        const error = errorText(e.error!);
        errors.set(e.run, error);
        return `! error ${error} at ${this.where(report?.at)}`;
      }
      case 'limit-fault':
        return `! limit fault ${report?.limit} at ${this.where(report?.at)}`;
      case 'cancelled':
        return '! cancelled';
      case 'effect-failed':
        return '! effect failed';
      default:
        return null;
    }
  }

  private where(at: At | undefined): string {
    if (!at) {
      return '?';
    }
    const placement = this.placements.get(at.unit);
    return placement
      ? where(at, placement, Infinity)
      : `${at.unit}:${at.line}:${at.col}`;
  }

  // A Run's lines are printed plainly while the Host keeps the prompt for it.
  private prefix(run: string): string {
    return this.foreground?.run === run ? '' : `[${run}] `;
  }

  // After a Pump, the Host keeps the prompt while the Foreground Run waits
  // on `read`, or only for a deadline; otherwise it goes on in the
  // background.
  private settleForeground() {
    const run = this.foreground?.run;
    if (!run || !this.lastSeg.has(run)) {
      this.foreground = null;
      this.state = { k: 'prompt' };
      return;
    }
    if ([...this.reads.values()].some(r => r.run === run)) {
      this.state = { k: 'read' };
      return;
    }
    const prompt = [...this.prompts].find(([, p]) => p.run === run);
    if (prompt) {
      this.state = { k: 'user', call: prompt[0], prompt: prompt[1].prompt };
      return;
    }
    const seg = this.lastSeg.get(run)!;
    // Under a virtual Clock, a deadline wait returns the prompt at once.
    if (
      this.virtual === null &&
      ['wait', 'wait-for', 'wait-for-any'].includes(seg.end) &&
      seg.calls.length === 0 &&
      seg.until !== undefined
    ) {
      this.state = { k: 'deadline', at: seg.until };
      return;
    }
    this.foreground = null;
    this.state = { k: 'prompt' };
  }
}

/**
 * One declaration's Declaration Documentation, as a name lookup finds it.
 * Handler Clauses are separate, in declaration order, numbered from 1.
 */
export type Doc = {
  /** A Handler Clause's number within its Selector, from 1; otherwise 0. */
  clause: number;
  declaration: 'function' | 'handler' | 'constant' | 'variable' | 'builtin';
  doc: string;
  /** `session`, `builtin` or the defining Library's name. */
  origin: string;
};

const docsOf = (found: readonly Doc[]): Doc[] =>
  found.map(({ origin, declaration, clause, doc }) => ({
    origin,
    declaration,
    clause,
    doc,
  }));

// A leading doc block that documents nothing is refused: one followed by a
// statement, an expression or an Import, or by no Entry at all.
const documentable = (entry: SyntaxNode, kind: string | null): boolean => {
  const doc = leadingDoc(entry);
  if (doc === 'pending') {
    return false;
  }
  if (doc === 'attached') {
    return (
      kind === 'declaration' &&
      !entry.children.some(
        c =>
          c.kind === 'node' &&
          c.rule === 'Declaration' &&
          c.children.some(u => u.kind === 'node' && u.rule === 'Use'),
      )
    );
  }
  return true;
};

// An Entry's declaration, with the names it declares.
const describe = (source: string): Declaration => {
  const checked = checkSource(source);
  const decl = viewSource(checked.tree!.root)[0]!;
  if (decl.k === 'use') {
    const uses = decl.imports.map(i => ({ local: i.local.text, name: i.name }));
    return {
      kind: 'use',
      library: decl.library,
      names: uses.map(u => u.local),
      uses,
      source,
    };
  }
  if (decl.k === 'handler' || decl.k === 'function') {
    return { kind: decl.k, names: [decl.name], source };
  }
  return { kind: decl.k, names: [decl.name.text], source };
};

// `:fix`'s declarations. Each one's lines run from the line after the last
// one's last line, without the blank lines at their start, to its own last
// line, so the comments before it go with it.
const fixDeclarations = (source: string, tree: SyntaxNode): Declaration[] => {
  const all = source.split('\n');
  let from = 0;
  return nodes(tree)
    .filter(n => n.rule === 'Declaration')
    .map(n => {
      const last = source.slice(0, n.end).trimEnd().split('\n').length - 1;
      let first = from;
      while (first < last && /^[ \t\r]*$/u.test(all[first]!)) {
        first++;
      }
      from = last + 1;
      return describe(all.slice(first, last + 1).join('\n'));
    });
};

// The session source with `decl` in it: in place of the declarations whose
// names it reuses, or at the end.
const placed = (
  declarations: readonly Declaration[],
  decl: Declaration,
): Declaration[] => {
  const next: Declaration[] = [];
  let done = false;
  for (const d of declarations) {
    const reused = d.names.filter(n => decl.names.includes(n));
    if (!reused.length) {
      next.push(d);
    } else if (d.kind === 'use') {
      const left = d.uses!.filter(u => !reused.includes(u.local));
      if (left.length) {
        next.push(usesDeclaration(d.library!, left));
      }
    } else if (!done && decl.kind !== 'use') {
      next.push(decl);
      done = true;
    }
  }
  if (!done) {
    next.push(decl);
  }
  return next;
};

const usesDeclaration = (
  library: string,
  uses: { local: string; name: string }[],
): Declaration => ({
  kind: 'use',
  library,
  names: uses.map(u => u.local),
  uses,
  source:
    uses.length === 1 && uses[0]!.local !== uses[0]!.name
      ? `use ${uses[0]!.name} from ${library} as ${uses[0]!.local}`
      : `use ${uses.map(u => u.name).join(', ')} from ${library}`,
});

// A position in a code unit, in the Entry's own lines where it falls in them.
const where = (
  at: Pick<LoadDiagnostic, 'line' | 'col' | 'unit'>,
  placement: Placement,
  length: number,
): string => {
  const line = at.line - placement.line;
  if (line < 1 || line > length) {
    return `${at.unit}:${at.line}:${at.col}`;
  }
  const col = line === 1 ? Math.max(1, at.col - placement.col) : at.col;
  return `${line}:${col}`;
};

// A command's first words, split on spaces, and refused unless exactly `n`.
const words = (rest: string, n: number): string[] => {
  const w = rest.trim().split(/\s+/u).filter(Boolean);
  return w.length === n ? w : refuse('bad arguments');
};

// A command's first word, and the text after it.
const split = (rest: string): [string, string] => {
  const m = /^(\S+)\s*(.*)$/su.exec(rest.trim());
  return m ? [m[1]!, m[2]!] : ['', ''];
};

// A value written in a Session Command, in the display form.
const display = (source: string): Value => {
  try {
    return readDisplay(source);
  } catch {
    return refuse('bad arguments');
  }
};

// An error map in a Session Command, which needs a text `code`.
const errorMap = (source: string): Value => {
  const error = display(source);
  if (error.kind !== 'map' || error.get('code').kind !== 'text') {
    refuse('bad arguments');
  }
  return error;
};
