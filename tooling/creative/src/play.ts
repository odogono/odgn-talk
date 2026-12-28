import {
  describeMismatches,
  mismatchesOf,
} from '@northtalk/tooling/mismatches';
import type { CanvasCommand } from '@northtalk/tooling/canvas';
import { Drawing, type DrawingChange, type DrawingMark } from './drawing';
import { grantDeclarations, grantsFor, type GrantStates } from './grants';
import { PUMP_FUEL } from './grants/elements';
import { elementShape } from './grants/grant';
import type { UserPrompt } from './grants/user';
import {
  compileProjectLibraries,
  dependentLibraries,
  importsOf,
} from './libraries';
import { FuelMeasurements } from './fuel';
import { PerformanceCapture } from './performance';
import type { DeepReadonly } from './readonly';
import { allElements } from './tree/rules';
import { ProjectTree, TreeError, type TreeParent } from './tree/project-tree';
import { propertiesForKind } from './tree/properties';
import { missingAddOn } from './elements/add-on';
import { isPlaceholderKind, kindOf, scriptKindOf } from './elements/registry';
// A Play Session owns its Group and a disposable copy of the authored Project.
import { scriptNameProblems } from './script-names';
import { LEAD_US, Transport, type MusicalWait } from './transport';
import { parseMiniNotation, wholeSoundPattern } from './mini-notation';
import {
  SoundPatterns,
  type HeardEvent,
  type PatternOptions,
  type PatternTarget,
} from './sound-patterns';
import { INVALID_PATTERN, type SoundCall } from './grants/sound';
import {
  instrumentAddOn,
  instrumentObjectKindNames,
  isMissingInstrumentKind,
} from './instruments/registry';
import {
  InstrumentSession,
  silentInstrumentBackend,
  type InstrumentBackend,
} from './instruments/session';
import {
  bool,
  defineObjectKind,
  HostError,
  list,
  LoadError,
  MailboxFull,
  musicalClockCapability,
  newGroup,
  parseSource,
  nothing,
  num,
  ScriptError,
  shape,
  text,
  type Call,
  type Grant,
  type HostObject,
  type ObjectElements,
  type ObjectKind,
  type PropDef,
  type PumpResult,
  type TsGroup,
  type Value,
} from '@northtalk/ts';
import type { DebugController } from '@northtalk/ts/debug';
import {
  type CanvasElement,
  type Element,
  type Page,
  palettesOf,
  type Project,
  type ProjectLibrary,
  type RichText,
  type ScriptSyntax,
  type TextElement,
} from './model';
import {
  compactDefinesHandler,
  mapCompactLine,
  prepareFolioSource,
  type CompactSourceMap,
} from './compact';
import {
  knownOwnerId,
  ownerId,
  scriptManifest,
  scriptOwners,
  scriptPage,
  type ScriptOwner as AuthoredOwner,
} from './script-manifest';
import {
  MESSAGE_FIRST_LINE,
  MESSAGE_HANDLER_LIMIT,
  messageHandler,
  messageSource,
  type LoadedMessageTarget,
} from './message-script';
import {
  DEFAULT_SAMPLER,
  isSoundAsset,
  SoundBoard,
  soundKey,
  type SoundBackend,
} from './sounds';
import { patternProblems, projectPatternNames } from './pattern-checks';
import { bindingProblems, boundChange } from './bindings';

type ScriptOwner = DeepReadonly<Project | Page | Element>;

// The Project Script's unit name; prefixed so it cannot collide with a
// Library name.
const PROJECT_UNIT = 'script:project';

// The author-facing name for a Script unit.
export const unitLabel = (name: string): string =>
  name === PROJECT_UNIT ? 'project' : name;

export type SourceTarget =
  | { kind: 'script'; owner: AuthoredOwner }
  | { kind: 'library'; library: DeepReadonly<ProjectLibrary> };

export type PlayProblem = {
  line: number;
  message: string;
  owner: AuthoredOwner;
  /** Absent for legacy Script-only callers. */
  target?: SourceTarget;
  unhandled?: { receiver?: string; selector: string };
};
export type PlayMessage =
  | 'startPlay'
  | 'openPage'
  | 'closePage'
  | 'click'
  | 'pointerEnter'
  | 'pointerLeave'
  | 'pointerHeld'
  | 'keyDown'
  | 'keyUp'
  | 'textChanged'
  | 'frame'
  | 'openScript'
  | 'change';

/** What a Punch In loads: one authored Script, or a Library by name. */
export type PunchTarget =
  | { kind: 'library'; name: string }
  | { kind: 'script'; owner: DeepReadonly<ScriptOwner> };

/**
 * How a Punch In was taken (ADR 0157): applied at the next Pump, waiting for
 * a bar, or not applied because the Script isn't loaded or a Run is stopped.
 * A load that fails later shows in Errors and keeps the old code.
 */
export type PunchReply =
  | { bar: number; kind: 'bar' }
  | { kind: 'notLoaded' }
  | { kind: 'now' }
  | { kind: 'resumeFirst' };

type Punch = {
  /** The first beat of the bar it waits for; undefined for at once. */
  count: number | undefined;
  key: string;
  source: string;
  target: PunchTarget;
};

type CstNode = {
  children?: CstNode[];
  kind: string;
  rule?: string;
  v?: string;
};

// Sources by the messages they handle; `pointerHeld` asks every frame.
const handlerCache = new Map<string, Map<string, boolean>>();
const HANDLER_CACHE_LIMIT = 256;

/** Whether a Script's source declares a Handler for `message`. */
export const definesHandler = (
  source: string,
  message: string,
  syntax?: ScriptSyntax,
): boolean => {
  const cacheKey = syntax === 'compact' ? `\0nt\0${source}` : source;
  let known = handlerCache.get(cacheKey);
  if (!known) {
    if (handlerCache.size >= HANDLER_CACHE_LIMIT) {
      handlerCache.clear();
    }
    known = new Map();
    handlerCache.set(cacheKey, known);
  }
  let defines = known.get(message);
  if (defines === undefined) {
    defines =
      syntax === 'compact'
        ? compactDefinesHandler(source, message)
        : declaresHandler(source, message);
    known.set(message, defines);
  }
  return defines;
};

const declaresHandler = (source: string, message: string): boolean => {
  let tree: CstNode | null;
  try {
    tree = parseSource(source).tree as CstNode | null;
  } catch {
    return false;
  }
  const first = (node: CstNode | undefined, rule: string) =>
    node?.children?.find(child => child.rule === rule);
  return (tree?.children ?? []).some(declaration => {
    const name = first(
      first(first(declaration, 'Handler'), 'MessageName'),
      'Name',
    );
    return name?.children?.[0]?.v === message;
  });
};

// Each Message Box command loads as a fresh ownerless Script under this
// prefix: the Core cannot unload Scripts, and the names change by Page.
const MESSAGE_SCRIPT = 'message:';

/** A `user` prompt the reader hasn't answered yet (chapter 7). */
export type { UserPrompt };
/** A shown prompt; its answer is ignored once the prompt is taken down. */
export type PendingPrompt = UserPrompt & {
  answer(value: boolean | string | readonly string[] | undefined): void;
  readonly script: string;
};
export type UserNotice = { message: string; title: string };

/** A Message Box command: its result, or why it could not run. */
/** `delivery` is the Request's, which the Runs it causes carry as their root. */
export type MessageOutcome =
  | { delivery: string; ok: true; result: Promise<Value> }
  | { error: string; ok: false };

export { PUMP_FUEL };

export class PlaySession {
  readonly #tree: ProjectTree;
  get project(): DeepReadonly<Project> {
    return this.#tree.project;
  }
  get objects(): ReadonlyMap<ScriptOwner, HostObject<ScriptOwner>> {
    return this.#objects;
  }
  get authored(): ReadonlyMap<ScriptOwner, ScriptOwner> {
    return this.#authored;
  }
  get owners(): ReadonlyMap<string, ScriptOwner> {
    return this.#owners;
  }
  /** The Library a loaded code unit was compiled from, if it was one. */
  libraryOf(unit: string): DeepReadonly<ProjectLibrary> | undefined {
    return this.#librarySources.get(unit);
  }
  /** The Compact source map for a loaded unit, when authored in `.nt`. */
  sourceMapOf(unit: string): CompactSourceMap | undefined {
    return this.#sourceMaps.get(unit);
  }
  readonly #sourceMaps = new Map<string, CompactSourceMap>();

  #debug: DebugController | undefined;
  /**
   * The Group's debug controller, made on first use: once made, the Group
   * steps every instruction through it, so a session without Breakpoints
   * never asks (ADR 0147).
   */
  get debug(): DebugController {
    if (!this.#debug) {
      this.#debug = this.group.debug();
      this.#debug.pauseOn(this.#pauseOn);
    }
    return this.#debug;
  }
  #pauseOn = { recoveryPause: false, uncaughtError: false };
  /**
   * Whether an uncaught error, or an Error that would end a Run while
   * Recovery Offers remain (ADR 0196), stops its Run. Each makes the debug
   * controller only when it could stop one: a Recovery Pause waits for
   * loaded code that declares an offer.
   */
  pauseOn(options: { recoveryPause?: boolean; uncaughtError?: boolean }): void {
    this.#pauseOn = { ...this.#pauseOn, ...options };
    if (
      this.debugging ||
      this.#pauseOn.uncaughtError ||
      (this.#pauseOn.recoveryPause && this.group.declaresOffers())
    ) {
      this.debug.pauseOn(this.#pauseOn);
    }
  }
  /** Code was loaded: an offer it declares may want the debugger now. */
  #loaded(): void {
    if (this.#pauseOn.recoveryPause && !this.debugging) {
      this.pauseOn({});
    }
  }
  /** Whether the debug controller has been made. */
  get debugging(): boolean {
    return this.#debug !== undefined;
  }
  /** The Group's state, read without a Host Input while a Run is stopped. */
  inspection() {
    return this.debugPaused ? this.debug.snapshot() : this.group.inspect();
  }
  /** Whether a Run is stopped at a Breakpoint or Statement Step. */
  get debugPaused(): boolean {
    return this.#debug?.isPaused ?? false;
  }
  /** This session's playing sounds, owned by the Scripts that started them. */
  readonly sounds: SoundBoard;
  readonly group: TsGroup;
  readonly performance: PerformanceCapture;
  #pendingWarnings: { message: string; selector: string }[] = [];
  #senders = new Map<string, string>();
  #unhandledRun: { receiver: string; sender: string } | undefined;
  #mismatches: string[] = [];
  readonly problems: PlayProblem[] = [];
  readonly #objects = new Map<ScriptOwner, HostObject<ScriptOwner>>();
  readonly #authored = new Map<ScriptOwner, DeepReadonly<ScriptOwner>>();
  readonly #owners = new Map<string, ScriptOwner>();
  #scripts = new Map<ScriptOwner, string>();
  #kinds = new Map<string, ObjectKind<ScriptOwner>>();
  #nextObject = 0;
  // Each `frame` Script's last delivery time, and whether its Run is pending.
  #frames = new Map<string, { busy: boolean; last: bigint | undefined }>();
  #pendingClones: DeepReadonly<Element>[] = [];
  // Drawings this session has drawn on, and those changed since last taken.
  #drawings = new Map<DeepReadonly<CanvasElement>, Drawing>();
  #changedDrawings = new Set<DeepReadonly<CanvasElement>>();
  // Canvases reset by a Run that a Pump cut off, by that Run's id. Their
  // changes wait until the Run ends or nothing is left to run, so the page
  // never draws a Drawing cleared but not yet redrawn (ADR 0116).
  #heldDrawings = new Map<DeepReadonly<CanvasElement>, string>();
  // Each authored Canvas's `ownerId`.
  #authoredCanvases = new Map<DeepReadonly<Element>, number>();
  #pageElements: ObjectElements<ScriptOwner> = {
    shape: elementShape,
    count: ({ native }) =>
      num(this.#tree.membersOf(native as TreeParent).length),
    at: ({ native }, index) => {
      const members = this.#tree.membersOf(native as TreeParent);
      const member = members[index > 0 ? index - 1 : members.length + index];
      return member ? this.#objects.get(member)!.value : nothing;
    },
    find: ({ native }, name) => {
      const member = this.#tree.find(native as TreeParent, name);
      return member ? this.#objects.get(member)!.value : nothing;
    },
    countCost: { fuel: 1, alloc: 0 },
    atCost: { fuel: 1, alloc: 0 },
    findCost: { fuel: 1, alloc: 0 },
  };
  #treeOperation<T>(operation: () => T): T {
    try {
      return operation();
    } catch (error) {
      if (error instanceof TreeError) {
        throw new ScriptError('out of domain', error.message);
      }
      throw error;
    }
  }
  isVisible(element: DeepReadonly<Element>): boolean {
    return this.#tree.isVisible(element);
  }
  elementsOf(
    page: DeepReadonly<Page> = this.page,
  ): readonly DeepReadonly<Element>[] {
    return this.#tree.elementsOf(page);
  }
  replaceRichText(
    element: DeepReadonly<TextElement>,
    value: DeepReadonly<RichText>,
  ): void {
    this.#tree.replaceRichText(element, value);
  }
  /** A reader's edit to editable text: the new text, then `textChanged`. */
  editText(
    element: DeepReadonly<TextElement>,
    next: DeepReadonly<RichText>,
  ): void {
    this.replaceRichText(element, next);
    this.send(element, 'textChanged');
  }
  reorder(parent: TreeParent, order: readonly DeepReadonly<Element>[]): void {
    this.#tree.reorder(parent, order);
  }

  #drawing(element: DeepReadonly<CanvasElement>): Drawing {
    let drawing = this.#drawings.get(element);
    if (!drawing) {
      drawing = new Drawing(element.drawing);
      this.#drawings.set(element, drawing);
    }
    return drawing;
  }

  /** A Canvas's Drawing as this session has it. */
  drawingOf(
    element: DeepReadonly<CanvasElement>,
  ): DeepReadonly<CanvasCommand[]> {
    return this.#drawing(element).commands;
  }

  /** What changed in a Canvas's Drawing since `mark`, if anything. */
  drawingChangesSince(
    element: DeepReadonly<CanvasElement>,
    mark?: DrawingMark,
  ): DrawingChange | undefined {
    return this.#drawing(element).changesSince(mark);
  }

  /**
   * The Canvases drawn on, created or cloned since this was last called,
   * leaving out those held back until the Run that reset them ends.
   */
  takeDrawingChanges(): DeepReadonly<CanvasElement>[] {
    const changed: DeepReadonly<CanvasElement>[] = [];
    for (const element of this.#changedDrawings) {
      if (!this.#tree.contains(element)) {
        this.#changedDrawings.delete(element);
      } else if (!this.#heldDrawings.has(element)) {
        this.#changedDrawings.delete(element);
        changed.push(element);
      }
    }
    return changed;
  }

  /** The index of the Page holding an Element, or -1 once it has gone. */
  pageIndexOf(element: DeepReadonly<Element>): number {
    const page = this.#tree.pageOf(element);
    return page ? this.project.pages.indexOf(page) : -1;
  }

  /** An authored Canvas's `ownerId`, if it is one and has an id. */
  authoredCanvas(element: DeepReadonly<CanvasElement>): number | undefined {
    return this.#authoredCanvases.get(element);
  }

  /** Writes each Drawing into this session's Project, for the Message Box in Edit. */
  commitDrawings(): void {
    this.#tree.transaction(() => {
      for (const [element, drawing] of this.#drawings) {
        if (this.#tree.contains(element)) {
          this.#tree.setDrawing(element, drawing.commands);
        }
      }
    });
  }

  #elementPage(value: Value): DeepReadonly<Page> {
    const page = this.project.pages.find(
      p => this.#objects.get(p) === value.asObject(),
    );
    if (!page) {
      throw new ScriptError('out of domain', 'Unknown Page');
    }
    return page;
  }

  #element(value: Value): {
    element: DeepReadonly<Element>;
    page: DeepReadonly<Page>;
  } {
    const object = value.asObject();
    const element = object?.native as DeepReadonly<Element> | undefined;
    const page = element && this.#tree.pageOf(element);
    if (element && page && this.#objects.get(element) === object) {
      return { page, element };
    }
    throw new ScriptError('out of domain', 'Unknown Element');
  }

  #install(root: DeepReadonly<Element>, parent: TreeParent): void {
    const page = 'kind' in parent ? this.#tree.pageOf(parent)! : parent;
    const install = (
      member: DeepReadonly<Element>,
      owner: TreeParent,
    ): void => {
      const object = this.group.object(
        this.#kinds.get(scriptKindOf(member.kind))!,
        `dynamic:${this.#nextObject++}`,
        member,
      );
      this.#objects.set(member, object);
      this.#authored.set(member, this.#authored.get(page)!);
      this.group.setParent(object, this.#objects.get(owner)!);
      if (member.kind === 'group') {
        for (const child of member.members) {
          install(child, member);
        }
      }
    };
    install(root, parent);
  }

  #setVisible(value: Value, visible: boolean): void {
    const palette = this.project.pages.find(
      p => this.#objects.get(p) === value.asObject(),
    );
    if (palette) {
      if (!palette.palette) {
        throw new ScriptError(
          'out of domain',
          `“${palette.name}” is a Page; go to it instead`,
        );
      }
      this.setPaletteOpen(palette.name, visible);
      return;
    }
    const { element } = this.#element(value);
    this.#tree.setProperty(element, 'visible', visible);
  }

  /** The Palettes, after the Pages (#1903). */
  get palettes(): readonly DeepReadonly<Page>[] {
    return palettesOf(this.project);
  }

  /**
   * The Palettes whose windows are open, by name. Each opens when Play
   * starts if it says so; Scripts and the reader open and close them, but
   * their Scripts run either way.
   */
  readonly openPalettes = new Set<string>();

  /** Opens or closes a Palette's window, by `show`, `hide` or the reader. */
  setPaletteOpen(name: string, open: boolean): void {
    if (
      !this.ended &&
      this.palettes.some(p => p.name === name) &&
      this.openPalettes.has(name) !== open
    ) {
      if (open) {
        this.openPalettes.add(name);
      } else {
        this.openPalettes.delete(name);
      }
      this.changed = true;
    }
  }

  // The state each Grant reads (#1453); the Grants are built once a session's
  // SoundBoard exists and are shared by every Script it loads.
  #grants!: ReturnType<typeof grantsFor> & Record<string, Grant<unknown>>;
  /** The session's Instruments, reached by name as Grants and objects. */
  readonly instruments: InstrumentSession;
  /** The Sound Patterns Scripts play and loop (ADR 0159). */
  readonly patterns: SoundPatterns;
  /** Each Instrument's object, by name. */
  #instrumentObjects: Record<string, HostObject> = {};
  #grantStates(): GrantStates {
    return {
      transport: { transport: this.transport },
      pages: {
        pageIndex: page => {
          const index = this.project.pages.findIndex(
            p => this.#objects.get(p) === page.value.asObject(),
          );
          const palette = this.project.pages[index]?.palette;
          if (palette) {
            throw new ScriptError(
              'out of domain',
              `“${this.project.pages[index]!.name}” is a Palette; show opens it`,
            );
          }
          return index;
        },
        requestPage: index => this.goTo(index),
      },
      elements: {
        create: (kind, pageObject, name, charge) => {
          const page = this.#elementPage(pageObject.value);
          return this.#treeOperation(() => {
            const element = this.#tree.create(kind, page, name, {
              authorize: charge,
              install: (root, parent) => this.#install(root, parent),
            });
            if (element.kind === 'canvas') {
              this.#changedDrawings.add(element);
            }
            return this.#objects.get(element)!.value;
          });
        },
        clone: (object, charge) => {
          const { element } = this.#element(object);
          return this.#treeOperation(() => {
            const cloned = this.#tree.clone(element, {
              authorize: charge,
              install: (root, parent) => this.#install(root, parent),
            });
            for (const [original, copy] of cloned.pairs) {
              this.#authored.set(copy, this.#authored.get(original)!);
              if (original.kind === 'canvas' && copy.kind === 'canvas') {
                const drawing = this.#drawings.get(original);
                if (drawing) {
                  this.#drawings.set(copy, new Drawing(drawing.commands));
                }
                this.#changedDrawings.add(copy);
              }
            }
            this.#pendingClones.push(...cloned.pairs.map(([, copy]) => copy));
            return this.#objects.get(cloned.root)!.value;
          });
        },
        remove: (object, charge) => {
          const { element } = this.#element(object);
          const removed = this.#treeOperation(() =>
            this.#tree.remove(element, { authorize: charge }),
          );
          for (const member of removed) {
            const name = this.#scripts.get(member);
            if (name) {
              this.#stopOwnerSounds(name);
              this.#frames.delete(name);
              this.#beats.delete(name);
              this.group.script(name)?.stop('Element deleted');
              this.#scripts.delete(member);
              this.#targets.delete(name);
            }
            this.group.dispose(this.#objects.get(member)!);
          }
        },
        find: (pageObject, name) => {
          const element = this.#tree.find(
            this.#elementPage(pageObject.value),
            name,
          );
          return element && this.#objects.get(element)!.value;
        },
      },
      sound: {
        play: (call, text, on, options) =>
          this.#soundPattern('play', call, text, on, options),
        loop: (call, text, on, options) =>
          this.#soundPattern('loop', call, text, on, options),
        stop: (call, target) => this.#stopSounds(call.scriptName, target),
        stopOwner: owner => this.#stopOwnerSounds(owner),
      },
      user: {
        ask: (call, prompt) => this.#ask(call, prompt),
        notify: (message, title) => {
          if (!this.ended) {
            this.notices.push({ message, title });
            this.changed = true;
          }
        },
      },
      folio: {
        setVisible: (element, visible) => this.#setVisible(element, visible),
      },
      canvas: {
        drawingOf: (object, runId) => {
          const { element } = this.#element(object.value);
          if (element.kind !== 'canvas') {
            throw new ScriptError('out of domain', 'Not a Canvas Element');
          }
          return command => {
            this.#drawing(element).add(command);
            this.#changedDrawings.add(element);
            if (command.op === 'clear' || command.op === 'background') {
              this.#heldDrawings.set(element, runId);
            }
          };
        },
      },
    };
  }

  #requestedPage: number | undefined;
  #closing:
    | {
        cancel: AbortController;
        deadline: bigint;
        done: boolean;
        id: string;
        target: number;
      }
    | undefined;
  /** Unanswered prompts, oldest first; the Play view shows the first. */
  readonly prompts: PendingPrompt[] = [];
  /** Notices not yet shown; the Play view takes them. */
  readonly notices: UserNotice[] = [];
  // One prompt per Script at a time; prompts from different Scripts queue.
  // An abandoned call (Stop, leaving the Page, a timeout) takes its prompt
  // down.
  #ask(call: Call<unknown>, prompt: UserPrompt): void {
    if (this.prompts.some(p => p.script === call.scriptName)) {
      throw new ScriptError(
        'user busy',
        'Another prompt is waiting for an answer',
      );
    }
    const remove = () => {
      const at = this.prompts.indexOf(pending);
      if (at >= 0) {
        this.prompts.splice(at, 1);
        this.changed = true;
      }
    };
    const pending: PendingPrompt = {
      ...prompt,
      script: call.scriptName,
      answer: value => {
        if (!this.prompts.includes(pending)) {
          return;
        }
        remove();
        call.answer(
          value === undefined
            ? nothing
            : typeof value === 'boolean'
              ? bool(value)
              : typeof value === 'string'
                ? text(value)
                : list(...value.map(item => text(item))),
        );
      },
    };
    this.prompts.push(pending);
    this.changed = true;
    call.signal.addEventListener('abort', remove);
  }

  /** Ends every sound and Sound Pattern a Script started. */
  #stopOwnerSounds(owner: string): void {
    this.sounds.stopOwner(owner);
    this.patterns.stop(owner);
  }

  /**
   * `stop`: everything the Script started, the Sound Pattern on one
   * Instrument, or a Project sound by its name.
   */
  #stopSounds(owner: string, target: Value | null | undefined): void {
    if (target === null || target === undefined) {
      this.#stopOwnerSounds(owner);
      return;
    }
    const name = target.kind === 'text' ? target.asText()! : undefined;
    if (name !== undefined && !this.instruments.names.includes(name)) {
      this.sounds.stop(owner, name);
      return;
    }
    this.patterns.stop(owner, this.#patternTarget(target).instrument);
  }

  /** The Instrument `on` names, or the default sampler without one. */
  #patternTarget(on: Value | null | undefined): PatternTarget {
    if (on === null || on === undefined) {
      return { instrument: DEFAULT_SAMPLER, sampler: true };
    }
    const native = on.asObject()?.native;
    const name =
      on.kind === 'text'
        ? on.asText()!
        : typeof native === 'string'
          ? native
          : undefined;
    const instrument = this.project.instruments.find(i => i.name === name);
    if (!instrument) {
      throw new ScriptError(
        'out of domain',
        name === undefined
          ? 'A Sound Pattern plays on an Instrument'
          : `No Instrument is named “${name}”`,
      );
    }
    return {
      instrument: instrument.name,
      sampler: instrument.kind === 'sampler',
    };
  }

  /** `with`'s options, checked against the sampler's ranges. */
  #patternOptions(
    options: Value | null | undefined,
  ): PatternOptions & { repeat?: boolean } {
    const found: { -readonly [K in keyof PatternOptions]: number } & {
      repeat?: boolean;
    } = {};
    if (options?.kind !== 'map') {
      return found;
    }
    const field = (key: string) =>
      options.hasKey(key) ? options.get(key) : undefined;
    const ranges = {
      gain: [0, 1],
      pan: [-1, 1],
      speed: [0.0625, 16],
    } as const;
    for (const key of ['gain', 'pan', 'speed'] as const) {
      const value = field(key)?.asDecimal()?.toNumberLossy();
      if (value === undefined) {
        continue;
      }
      const [min, max] = ranges[key];
      if (!(value >= min && value <= max)) {
        throw new ScriptError(
          'out of domain',
          `A pattern’s ${key} is from ${min} to ${max}`,
        );
      }
      found[key] = value;
    }
    const repeat = field('repeat')?.asBool();
    if (repeat !== undefined && repeat !== null) {
      found.repeat = repeat;
    }
    return found;
  }

  /**
   * `play` and `loop` (ADR 0159). Without `on`, a text that names a whole
   * Project sound plays it as one step on the default sampler, and `play`
   * `with {repeat: true}` repeats it outside the Transport. Any other text
   * is Mini-Notation, checked here since a text built at run time has no
   * load-time check (ADR 0161).
   */
  #soundPattern(
    verb: 'loop' | 'play',
    call: SoundCall,
    source: string,
    on: Value | null | undefined,
    options: Value | null | undefined,
  ): void {
    const { repeat, ...given } = this.#patternOptions(options);
    const target = this.#patternTarget(on);
    const owner = call.scriptName;
    const names =
      (on === null || on === undefined) &&
      this.project.assets.some(a => a.name === source && isSoundAsset(a));
    // Only a repeating whole sound plays outside the Transport, as it
    // always has; every other `play` is timed by it (ADR 0161).
    if (verb === 'play' && names && repeat === true) {
      this.#playSound(owner, source, true);
      return;
    }
    if (repeat !== undefined) {
      throw new ScriptError(
        'out of domain',
        verb === 'loop'
          ? 'A loop repeats every bar; `repeat` is for playing a whole Project sound'
          : `No Project sound is named “${source}” to repeat`,
      );
    }
    const parsed = names
      ? ({ ok: true, pattern: wholeSoundPattern(source) } as const)
      : parseMiniNotation(source);
    if (!parsed.ok) {
      throw new ScriptError(
        INVALID_PATTERN,
        `Pattern “${source}”: ${parsed.error.message}`,
      );
    }
    const sounds = projectPatternNames(this.project).sounds;
    for (const word of parsed.pattern.words()) {
      const { name, note } = word.value;
      const key = soundKey(word.value);
      if (target.sampler ? !sounds.has(key) : note === undefined) {
        throw new ScriptError(
          INVALID_PATTERN,
          target.sampler
            ? // Not missingSoundMessage: the Errors window's quick fix reads
              // that, and the load check has offered it already (#2173).
              `The pattern step “${key}” names no Project sound`
            : `“${name}” is not a note ${target.instrument} can play`,
        );
      }
    }
    const sound = { pattern: parsed.pattern, text: source, options: given };
    const at = this.musicalTimeOf(call);
    if (verb === 'loop') {
      this.patterns.loop(owner, target, sound, call.now, at);
    } else {
      this.patterns.play(owner, target, sound, at ?? call.now);
    }
  }

  #playSound(owner: string, name: string, loop: boolean): void {
    const asset = this.project.assets.find(a => a.name === name);
    if (!asset || !isSoundAsset(asset)) {
      throw new ScriptError('out of domain', `No sound named “${name}”`);
    }
    try {
      this.sounds.play(owner, asset, loop);
    } catch (error) {
      if (error instanceof ScriptError) {
        throw error;
      }
      throw new ScriptError(
        'out of domain',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  ended = false;
  changed = false;

  constructor(
    project: DeepReadonly<Project>,
    public pageIndex = 0,
    options: {
      events?: boolean;
      /** Hears each Pattern Event as it is sent to sound (#2176). */
      heard?: (event: HeardEvent) => void;
      /** Where Instrument commands go; nowhere when absent. */
      instrumentBackend?: InstrumentBackend;
      performanceNow?: () => number;
      /**
       * Seeds the generator `random` draws from, so a test can repeat a
       * game; 0 when absent. Browse and Present pass the clock.
       */
      seed?: bigint;
      soundBackend?: SoundBackend;
    } = {},
  ) {
    this.performance = new PerformanceCapture(options.performanceNow);
    this.#events = options.events !== false;
    this.group = newGroup({
      name: 'play',
      trace: line => this.#trace(line),
      musicalClock: musicalClockCapability(
        { wait: (call, count) => this.#musicalWait(call, count) },
        { wait: { fuel: 1 } },
      ),
      ...(options.seed === undefined ? {} : { seed: options.seed }),
    });
    this.sounds = new SoundBoard(options.soundBackend, (sound, message) => {
      const owner = this.#owners.get(sound.owner);
      if (owner) {
        this.problems.push({
          owner: this.#authored.get(owner)!,
          line: 1,
          message: `Sound “${sound.name}” could not play: ${message}`,
        });
      }
    });
    // An Instrument whose Add-on isn't loaded has no Grant, so Scripts that
    // play it fail; the Errors window says which Add-on it needs (ADR 0162).
    for (const instrument of project.instruments) {
      if (isMissingInstrumentKind(instrument.kind)) {
        this.problems.push({
          owner: project,
          line: 1,
          message: `Instrument “${instrument.name}” needs the Add-on ${instrumentAddOn(instrument.kind)}, which isn't loaded`,
        });
      }
    }
    // A binding that can't apply is reported; its control still sends
    // `change` (#1904).
    for (const { element, message } of bindingProblems(project)) {
      this.problems.push({ owner: element, line: 1, message });
    }
    this.instruments = new InstrumentSession(
      project.instruments,
      options.instrumentBackend,
      call => this.musicalTimeOf(call),
    );
    // A session without events is Edit's, where a loop waits for Browse.
    this.patterns = new SoundPatterns(
      this.transport,
      options.instrumentBackend ?? silentInstrumentBackend,
      { loopsPlay: options.events !== false, heard: options.heard },
    );
    this.#grants = {
      ...grantsFor(this.#grantStates()),
      ...this.instruments.grants(),
    };
    const names = scriptNameProblems(project);
    if (names.length) {
      throw new Error(names.map(p => p.message).join('\n'));
    }
    // Play shows Pages; a Palette shows in its window instead.
    if (project.pages[pageIndex]?.palette) {
      this.pageIndex = 0;
    }
    this.#tree = new ProjectTree(project, undefined, { trackWork: true });
    this.#tree.subscribe(() => {
      this.changed = true;
    });
    const originals = scriptOwners(project);
    const copies = scriptOwners(this.project);
    const instrumentNames = instrumentObjectKindNames();
    this.#kinds = new Map(
      scriptManifest(project, project)
        .objectKinds.filter(def => !instrumentNames.has(def.name))
        .map(def => {
          const props: Record<string, PropDef<ScriptOwner>> = {};
          const descriptors = propertiesForKind(def.name);
          for (const prop of def.props) {
            const key = prop.name;
            const descriptor = descriptors.get(key)!;
            props[key] = {
              ...(prop.setCost ? { setCost: prop.setCost } : {}),
              shape:
                prop.shape === 'number'
                  ? shape.number
                  : prop.shape === 'boolean'
                    ? shape.bool
                    : shape.text,
              get: ({ native }) => {
                if ('kind' in native && isPlaceholderKind(native.kind)) {
                  throw new ScriptError(
                    'out of domain',
                    missingAddOn(native.name, native.kind),
                  );
                }
                const value = descriptor.get(native);
                return typeof value === 'number'
                  ? num(value)
                  : typeof value === 'boolean'
                    ? bool(value)
                    : text(String(value));
              },
              ...(!prop.readOnly
                ? {
                    set: (
                      { native }: HostObject<ScriptOwner>,
                      value: Value,
                    ) => {
                      if ('kind' in native && isPlaceholderKind(native.kind)) {
                        throw new ScriptError(
                          'out of domain',
                          missingAddOn(native.name, native.kind),
                        );
                      }
                      const next =
                        value.kind === 'number'
                          ? value.asDecimal()!.toNumberLossy()
                          : value.kind === 'boolean'
                            ? value.asBool()!
                            : value.asText()!;
                      this.#treeOperation(() =>
                        this.#tree.setProperty(native, key, next),
                      );
                    },
                  }
                : {}),
            };
          }
          return [
            def.name,
            defineObjectKind<ScriptOwner>({
              name: def.name,
              props,
              ...(['page', 'group'].includes(def.name)
                ? { elements: this.#pageElements }
                : {}),
            }),
          ];
        }),
    );
    for (const [i, owner] of copies.entries()) {
      this.#authored.set(owner, originals[i]!);
      const authoredId = knownOwnerId(originals[i]!);
      if (
        'kind' in owner &&
        owner.kind === 'canvas' &&
        authoredId !== undefined
      ) {
        this.#authoredCanvases.set(owner, authoredId);
      }
      const kind =
        'kind' in owner
          ? scriptKindOf(owner.kind)
          : owner === this.project
            ? 'project'
            : 'page';
      this.#objects.set(
        owner,
        this.group.object(this.#kinds.get(kind)!, String(i), owner),
      );
    }
    for (const page of this.project.pages) {
      this.group.setParent(
        this.#objects.get(page)!,
        this.#objects.get(this.project)!,
      );
      for (const element of allElements(page.elements)) {
        this.group.setParent(
          this.#objects.get(element)!,
          this.#objects.get(this.#tree.parentOf(element)!)!,
        );
      }
    }
    for (const [name, kind] of this.instruments.objectKinds()) {
      this.#instrumentObjects[name] = this.group.object(
        kind,
        `instrument:${name}`,
        name,
      );
    }
    const compiled = compileProjectLibraries(
      project.libraries,
      grantDeclarations(),
    );
    for (const [libName, map] of compiled.maps) {
      this.#sourceMaps.set(libName, map);
    }
    for (const library of compiled.libraries) {
      this.group.addLibrary(library);
    }
    for (const problem of compiled.problems) {
      this.problems.push({
        owner: project,
        line: problem.line,
        message: problem.message,
        target: { kind: 'library', library: problem.library },
      });
    }
    this.#librarySources = new Map(
      project.libraries.map(library => [library.name, library]),
    );
    // Palette Scripts load once, as the Project Script does, and run across
    // Page changes until Stop (#1903).
    for (const palette of this.palettes) {
      if (palette.palette!.openOnPlay) {
        this.openPalettes.add(palette.name);
      }
    }
    this.#load([
      this.project,
      ...this.palettes.flatMap(palette => [
        palette,
        ...allElements(palette.elements),
      ]),
      this.page,
      ...allElements(this.page.elements),
    ]);
    // A session that only runs Message Box commands sends no events.
    if (this.#events) {
      this.send(this.project, 'startPlay');
      this.send(this.page, 'openPage');
    }
  }

  /**
   * Runs in a selected loaded Script, or in the ownerless showing-Page
   * context by default. Targeted expressions are tried first so a bare
   * Script Variable reads its value instead of sending a message.
   */
  runMessage(command: string, target?: number): MessageOutcome {
    return this.#run(command, target, false);
  }

  /** Runs a Watch: one expression, never a statement (ADR 0129). */
  runWatch(expression: string, target?: number): MessageOutcome {
    return this.#run(expression, target, true);
  }

  #run(
    command: string,
    target: number | undefined,
    expression: boolean,
  ): MessageOutcome {
    if (this.ended || this.navigating) {
      return { ok: false, error: 'The Page is changing; try again.' };
    }
    if (target !== undefined) {
      return this.#runTargetedMessage(command, target, expression);
    }
    // A Watch reruns often, so it keeps its Script while the Page stays.
    if (expression && this.#watchPage !== this.page) {
      this.#watchPage = this.page;
      this.#watchScripts.clear();
    }
    let first: string | undefined;
    for (const source of expression
      ? [messageSource(`return ${command}`)]
      : [messageSource(command), messageSource(`return ${command}`)]) {
      try {
        let name = expression ? this.#watchScripts.get(command) : undefined;
        if (!name) {
          name = this.#loadMessage(source);
          if (expression) {
            this.#watchScripts.set(command, name);
          }
        }
        const request = this.group.script(name)!.request({
          name: 'runMessage',
        });
        return {
          ok: true,
          delivery: request.id,
          result: request.result.catch((error: unknown) => {
            throw new Error(
              this.#messageErrors.get(name) ??
                (error instanceof Error ? error.message : String(error)),
            );
          }),
        };
      } catch (error) {
        if (!(error instanceof LoadError)) {
          throw error;
        }
        first ??= error.diagnostics
          .map(d => `line ${d.line - MESSAGE_FIRST_LINE + 1}: ${d.code}`)
          .join('; ');
      }
    }
    return { ok: false, error: first ?? 'Could not run' };
  }

  #loadMessage(source: string): string {
    const objects = {
      ...Object.fromEntries(
        this.project.pages.map(p => [p.name, this.#objects.get(p)!]),
      ),
      ...this.#instrumentObjects,
      ...Object.fromEntries(
        allElements(this.page.elements).map(e => [
          e.name,
          this.#objects.get(e)!,
        ]),
      ),
      thisPage: this.#objects.get(this.page)!,
      project: this.#objects.get(this.project)!,
    };
    const name = `${MESSAGE_SCRIPT}${++this.#messages}`;
    this.group.load({
      name,
      source,
      objects,
      grants: this.#grants,
    });
    this.#loaded();
    return name;
  }
  #targets = new Map<
    string,
    LoadedMessageTarget & { commands: Map<string, string>; next: number }
  >();
  #nextTarget = 0;
  #commandUnits = new Set<string>();
  #commandRequests = new Map<string, { error?: string }>();

  get messageTargets(): LoadedMessageTarget[] {
    return this.ended
      ? []
      : [...this.#targets.values()].map(({ id, label, source, manifest }) => ({
          id,
          label,
          source,
          manifest,
        }));
  }

  /** The loaded instance corresponding to one authored editor identity. */
  messageTargetForOwner(id: number): number | undefined {
    for (const [name, target] of this.#targets) {
      const owner = this.#owners.get(name);
      if (owner && ownerId(this.#authored.get(owner) ?? owner) === id) {
        return target.id;
      }
    }
    return undefined;
  }

  #runTargetedMessage(
    command: string,
    id: number,
    expression: boolean,
  ): MessageOutcome {
    const entry = [...this.#targets.entries()].find(
      ([, target]) => target.id === id,
    );
    if (!entry) {
      return {
        ok: false,
        error: 'The selected Script is unavailable. Choose a context.',
      };
    }
    const [name, target] = entry;
    const script = this.group.script(name)!;
    let handler = target.commands.get(command);
    if (!handler) {
      if (target.commands.size >= MESSAGE_HANDLER_LIMIT) {
        return {
          ok: false,
          error:
            'This Script has reached 1,000 distinct commands. Restart Play to run a new command.',
        };
      }
      handler = messageHandler(
        target.source + JSON.stringify(target.manifest.objects),
        target.next,
      );
      let first: string | undefined;
      let extended = false;
      for (const body of expression
        ? [`return ${command}`]
        : [`return ${command}`, command]) {
        const source = `on ${handler}\n${body}\nend ${handler}`;
        try {
          // A command cannot escape its wrapper to add Script declarations.
          const tree = parseSource(source).tree as CstNode | null;
          if (
            tree &&
            tree.children?.filter(child => child.rule === 'Declaration')
              .length !== 1
          ) {
            first ??= 'Only statements and expressions are allowed.';
            continue;
          }
          script.extend(source);
          this.#loaded();
          extended = true;
          break;
        } catch (error) {
          if (!(error instanceof LoadError)) {
            return {
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            };
          }
          first ??= error.diagnostics
            .map(d => `line ${d.line - MESSAGE_FIRST_LINE + 1}: ${d.code}`)
            .join('; ');
        }
      }
      if (!extended) {
        return { ok: false, error: first ?? 'Could not run' };
      }
      target.commands.set(command, handler);
      target.next = Number(handler.slice('folioMessage'.length)) + 1;
      this.#commandUnits.add(`${name}+${target.commands.size}`);
    }
    try {
      const request = script.request({ name: handler });
      const outcome: { error?: string } = {};
      this.#commandRequests.set(request.id, outcome);
      return {
        ok: true,
        delivery: request.id,
        result: request.result
          .catch((error: unknown) => {
            throw new Error(
              outcome.error ??
                (error instanceof Error ? error.message : String(error)),
            );
          })
          .finally(() => this.#commandRequests.delete(request.id)),
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  #messages = 0;
  #watchPage: PlaySession['page'] | undefined;
  #watchScripts = new Map<string, string>();
  #librarySources = new Map<string, DeepReadonly<ProjectLibrary>>();
  #messageErrors = new Map<string, string>();

  #load(owners: ScriptOwner[]): void {
    const pages = {
      ...Object.fromEntries(
        this.project.pages.map(p => [p.name, this.#objects.get(p)!]),
      ),
      ...this.#instrumentObjects,
    };
    // A Script on a Palette sees the Palette's Elements, and the Palette as
    // `thisPage`, whichever Page is showing.
    const containerObjects = new Map<
      DeepReadonly<Page>,
      Record<string, HostObject<ScriptOwner>>
    >();
    const objectsOf = (container: DeepReadonly<Page>) => {
      let objects = containerObjects.get(container);
      if (!objects) {
        objects = {
          ...pages,
          ...Object.fromEntries(
            allElements(container.elements).map(e => [
              e.name,
              this.#objects.get(e)!,
            ]),
          ),
          thisPage: this.#objects.get(container)!,
          project: this.#objects.get(this.project)!,
        };
        containerObjects.set(container, objects);
      }
      return objects;
    };
    const patternNames = projectPatternNames(this.project);
    for (const owner of owners) {
      // Scripts see a placeholder's reads fail only as a Host error, so the
      // Errors window says which Add-on it needs (ADR 0162).
      if ('kind' in owner && isPlaceholderKind(owner.kind)) {
        this.problems.push({
          owner,
          line: 1,
          message: missingAddOn(owner.name, owner.kind),
        });
      }
      if (!owner.script?.trim()) {
        continue;
      }
      const id = this.#objects.get(owner)!.id;
      const suffix = id.startsWith('dynamic:') ? `:${id}` : '';
      const container =
        owner === this.project
          ? undefined
          : 'kind' in owner
            ? this.#tree.pageOf(owner)!
            : (owner as DeepReadonly<Page>);
      const name = !container
        ? PROJECT_UNIT
        : owner === container
          ? `${container.palette ? 'palette' : 'page'}:${container.name}`
          : `element:${container.name}/${owner.name}${suffix}`;
      this.#owners.set(name, owner);
      this.#scripts.set(owner, name);
      const objects = container ? objectsOf(container) : pages;
      const prepared = prepareFolioSource(
        owner.script,
        owner.scriptSyntax,
        `${name}.nt`,
      );
      if (!prepared.ok) {
        for (const diagnostic of prepared.diagnostics) {
          this.problems.push({
            owner: this.#authored.get(owner)!,
            line: diagnostic.line,
            message: diagnostic.message,
          });
        }
        continue;
      }
      const talkSource = prepared.source;
      // A bad pattern is reported but never stops the Script loading.
      for (const problem of patternProblems(talkSource, patternNames)) {
        this.problems.push({
          owner: this.#authored.get(owner)!,
          line: mapCompactLine(prepared.map, problem.line),
          message: problem.message,
        });
      }
      try {
        this.#frames.delete(name);
        this.#beats.delete(name);
        this.#targets.delete(name);
        for (const unit of this.#commandUnits) {
          if (unit.startsWith(`${name}+`)) {
            this.#commandUnits.delete(unit);
          }
        }
        const existing = this.group.script(name);
        if (existing) {
          const reports = existing.reload(talkSource, 'reset variables');
          this.fuel.observe(reports);
          this.performance.reports(reports);
        } else {
          this.group.load({
            name,
            source: talkSource,
            owner: this.#objects.get(owner),
            objects,
            grants: this.#grants,
          });
        }
        if (prepared.map) {
          this.#sourceMaps.set(name, prepared.map);
        } else {
          this.#sourceMaps.delete(name);
        }
        this.#loaded();
        this.#register(name, owner, talkSource);
        this.#openScript(name, talkSource);
      } catch (error) {
        if (!(error instanceof LoadError)) {
          throw error;
        }
        for (const diagnostic of error.diagnostics) {
          this.problems.push({
            owner: this.#authored.get(owner)!,
            line: mapCompactLine(prepared.map, diagnostic.line, diagnostic.col),
            message: diagnostic.code,
          });
        }
      }
    }
  }

  /** Whether this session sends events; Edit's Message Box session doesn't. */
  readonly #events: boolean;

  // A loaded Script's Message Box context and its `frame` and `beat`.
  #register(name: string, owner: ScriptOwner, source: string): void {
    this.#targets.set(name, {
      id: ++this.#nextTarget,
      label: unitLabel(name),
      source,
      manifest: scriptManifest(this.project, owner),
      commands: new Map(),
      next: 1,
    });
    if (definesHandler(source, 'frame')) {
      this.#frames.set(name, { busy: false, last: undefined });
      this.performance.frameScript(name);
    } else {
      this.#frames.delete(name);
    }
    if (definesHandler(source, 'beat')) {
      this.#beats.add(name);
    } else {
      this.#beats.delete(name);
    }
  }

  // `openScript` goes straight to a Script that has just loaded or been
  // Punched In, never up the Message Path (ADR 0157).
  #openScript(name: string, source: string): void {
    if (this.#events && definesHandler(source, 'openScript')) {
      this.group.script(name)!.deliver({ name: 'openScript', args: [] });
    }
  }

  /** Punch Ins waiting for their bar or the next Pump, oldest first. */
  #punches: Punch[] = [];

  /**
   * Punches In an edited Script or Library (ADR 0157): its loaded Scripts
   * reload with their Script Variables and mailbox, then get `openScript`.
   * A Script that keeps musical time, handling `beat` or owning a Sound
   * Pattern, waits for the next bar; any other applies at the next Pump.
   * Applying waits while the session is paused, and is refused while a Run
   * is stopped, since the reload would discard it.
   */
  punchIn(target: PunchTarget, source: string, now: bigint): PunchReply {
    if (this.debugPaused) {
      return { kind: 'resumeFirst' };
    }
    const names = this.#punched(target);
    if (this.ended || !names.length) {
      return { kind: 'notLoaded' };
    }
    const musical = names.some(
      name => this.#beats.has(name) || this.patterns.owns(name),
    );
    const count = musical ? this.#nextBarCount(now) : undefined;
    const key =
      target.kind === 'library'
        ? `library:${target.name}`
        : `script:${ownerId(target.owner)}`;
    // A second Punch In before the bar replaces the first.
    this.#punches = this.#punches.filter(punch => punch.key !== key);
    this.#punches.push({ count, key, source, target });
    return count === undefined
      ? { kind: 'now' }
      : { kind: 'bar', bar: this.transport.position(count).bar };
  }

  /** The loaded Scripts a Punch In reloads, by name. */
  #punched(target: PunchTarget): string[] {
    if (target.kind === 'script') {
      return [...this.#targets.keys()].filter(name => {
        const owner = this.#owners.get(name);
        return owner && this.#authored.get(owner) === target.owner;
      });
    }
    const affected = dependentLibraries(this.project.libraries, target.name);
    return [...this.#targets].flatMap(([name, loaded]) =>
      importsOf(loaded.source, 'script').some(i => affected.has(i.name))
        ? [name]
        : [],
    );
  }

  /** The first beat of the next bar to start at least a lead after `now`. */
  #nextBarCount(now: bigint): number | undefined {
    if (!this.transport.running) {
      return undefined;
    }
    const transport = this.transport;
    return transport.countOfBar(
      transport.barLineFrom(transport.countAt(now + LEAD_US)),
    );
  }

  /** When the next waiting Punch In applies. */
  #nextPunch(): bigint | undefined {
    let next: bigint | undefined;
    for (const { count } of this.#punches) {
      const due =
        count === undefined || !this.transport.running
          ? 0n
          : this.transport.timeOf(count) - LEAD_US;
      if (next === undefined || due < next) {
        next = due;
      }
    }
    return next;
  }

  // Before the bar's beats and steps go out, so the new code gets its first
  // `beat` and its Sound Patterns start on the bar the old ones end.
  #applyPunches(now: bigint): void {
    if (!this.#punches.length || this.ended || this.navigating) {
      return;
    }
    const due = this.#punches.filter(
      ({ count }) =>
        count === undefined ||
        !this.transport.running ||
        now >= this.transport.timeOf(count) - LEAD_US,
    );
    this.#punches = this.#punches.filter(punch => !due.includes(punch));
    for (const punch of due) {
      const names = this.#punched(punch.target);
      if (punch.count !== undefined && this.transport.running) {
        const time = this.transport.timeOf(punch.count);
        for (const name of names) {
          this.patterns.punchedAt(name, this.transport.barAt(punch.count));
          this.#punchedTimes.set(name, time);
        }
      }
      if (punch.target.kind === 'library') {
        this.#punchLibrary(punch.target.name, punch.source, names);
      } else {
        this.#punchScripts(names, punch.source);
      }
    }
  }

  #punchScripts(names: string[], source: string): void {
    const patternNames = projectPatternNames(this.project);
    for (const name of names) {
      const owner = this.#owners.get(name)!;
      const authored = this.#authored.get(owner)!;
      const prepared = prepareFolioSource(
        source,
        owner.scriptSyntax,
        `${name}.nt`,
      );
      if (!prepared.ok) {
        for (const diagnostic of prepared.diagnostics) {
          this.problems.push({
            owner: authored,
            line: diagnostic.line,
            message: diagnostic.message,
          });
        }
        continue;
      }
      const talkSource = prepared.source;
      try {
        const reports = this.group
          .script(name)!
          .reload(talkSource, 'carry variables', { keepMailbox: true });
        this.fuel.observe(reports);
        this.performance.reports(reports);
        if (prepared.map) {
          this.#sourceMaps.set(name, prepared.map);
        } else {
          this.#sourceMaps.delete(name);
        }
        this.#loaded();
      } catch (error) {
        this.#punchFailed(error, authored, undefined, prepared.map);
        continue;
      }
      for (const problem of patternProblems(talkSource, patternNames)) {
        this.problems.push({
          owner: authored,
          line: mapCompactLine(prepared.map, problem.line),
          message: problem.message,
        });
      }
      this.#tree.setScript(owner, source);
      this.#afterPunch(name, owner, talkSource);
    }
  }

  #punchLibrary(name: string, source: string, scripts: string[]): void {
    const library = this.project.libraries.find(l => l.name === name);
    if (!library) {
      return;
    }
    const compiled = compileProjectLibraries(
      this.project.libraries.map(l => (l === library ? { ...l, source } : l)),
      grantDeclarations(),
    );
    const replacement = compiled.libraries.find(l => l.name === name);
    const failed = compiled.problems.filter(p => p.library.name === name);
    if (!replacement || failed.length) {
      for (const problem of failed) {
        this.problems.push({
          owner: this.project,
          line: problem.line,
          message: problem.message,
          target: { kind: 'library', library },
        });
      }
      return;
    }
    try {
      // Every importer reloads on one call, all or none, keeping its mailbox.
      const reports = this.group.replaceLibrary(
        replacement,
        'carry variables',
        { keepMailbox: true },
      );
      this.fuel.observe(reports);
      this.performance.reports(reports);
      const libMap = compiled.maps.get(name);
      if (libMap) {
        this.#sourceMaps.set(name, libMap);
      } else {
        this.#sourceMaps.delete(name);
      }
      this.#loaded();
    } catch (error) {
      this.#punchFailed(error, this.project, library, compiled.maps.get(name));
      return;
    }
    if (library.id !== undefined) {
      this.#tree.setLibrarySource(library.id, source);
    }
    for (const updated of this.project.libraries) {
      this.#librarySources.set(updated.name, updated);
    }
    for (const script of scripts) {
      const owner = this.#owners.get(script)!;
      this.#afterPunch(script, owner, this.#targets.get(script)!.source);
    }
  }

  // A failed load leaves the old code running and reports in Errors.
  #punchFailed(
    error: unknown,
    owner: DeepReadonly<ScriptOwner>,
    library?: DeepReadonly<ProjectLibrary>,
    candidateMap?: CompactSourceMap,
  ): void {
    const target = library
      ? { target: { kind: 'library' as const, library } }
      : {};
    if (error instanceof LoadError) {
      for (const diagnostic of error.diagnostics) {
        const importer = this.#owners.get(diagnostic.unit);
        const map = importer
          ? this.#sourceMaps.get(diagnostic.unit)
          : candidateMap;
        const line = mapCompactLine(map, diagnostic.line, diagnostic.col);
        this.problems.push(
          importer
            ? {
                owner: this.#authored.get(importer)!,
                line,
                message: diagnostic.code,
              }
            : {
                owner,
                line,
                message: diagnostic.code,
                ...target,
              },
        );
      }
    } else if (error instanceof HostError) {
      this.problems.push({
        owner,
        line: 1,
        message: `Could not Punch In: ${error.message}`,
        ...target,
      });
    } else {
      throw error;
    }
  }

  #afterPunch(name: string, owner: ScriptOwner, source: string): void {
    for (const unit of this.#commandUnits) {
      if (unit.startsWith(`${name}+`)) {
        this.#commandUnits.delete(unit);
      }
    }
    this.#register(name, owner, source);
    this.#openScript(name, source);
    this.changed = true;
  }

  /** Changes Page as a Script's `go to` does, by closing this one first. */
  goTo(index: number): void {
    if (!this.ended && !this.#closing) {
      this.#requestedPage = index;
    }
  }

  get navigating(): boolean {
    return this.#closing !== undefined || this.#requestedPage !== undefined;
  }

  #finishNavigation(): void {
    const closing = this.#closing!;
    closing.cancel.abort();
    for (const [name, owner] of this.#owners) {
      if (scriptPage(this.project, owner) === this.page) {
        this.#stopOwnerSounds(name);
        this.#frames.delete(name);
        this.#beats.delete(name);
        this.group.script(name)?.stop('Left Page');
        this.#targets.delete(name);
      }
    }
    this.pageIndex = closing.target;
    this.#closing = undefined;
    this.#load([this.page, ...allElements(this.page.elements)]);
    this.changed = true;
    this.send(this.page, 'openPage');
  }

  // Reports omit Script-sent unhandled messages. The public Trace carries
  // those messages and the Segment's sender; collect immediate records until
  // their enclosing Segment record identifies the executing Script.
  #trace(line: string): void {
    const segment = /^seg (\S+) (?:start|resume|continue)\b/u.exec(line);
    if (segment) {
      const run = segment[1]!;
      const sender = / from=(\S+)/u.exec(line)?.[1];
      if (sender) {
        this.#senders.set(run, sender);
      }
      for (const message of this.#pendingWarnings) {
        this.#warn(run, message);
      }
      this.#pendingWarnings = [];
      this.#unhandledRun = undefined;
    }
    const ended = /^run (\S+) outcome=(\S+)/u.exec(line);
    if (ended) {
      const receiver = ended[1]!;
      const sender = this.#senders.get(receiver);
      this.#unhandledRun =
        ended[2] === 'unhandled' && sender ? { receiver, sender } : undefined;
      this.#senders.delete(receiver);
      // Why the receiver's clauses passed it by (ADR 0172).
      this.#mismatches =
        ended[2] === 'unhandled'
          ? describeMismatches(mismatchesOf(line) ?? [])
          : [];
    }
    const unhandled = /^unhandled message=(\S+)/u.exec(line);
    if (unhandled) {
      const selector = unhandled[1]!;
      const message = {
        selector,
        message: [selector, ...this.#mismatches].join('\n  '),
      };
      this.#mismatches = [];
      if (this.#unhandledRun) {
        this.#warn(
          this.#unhandledRun.sender,
          message,
          this.#unhandledRun.receiver,
        );
      } else {
        this.#pendingWarnings.push(message);
      }
      this.#unhandledRun = undefined;
    }
  }

  #runOwner(run: string) {
    return this.#owners.get(run.replace(/\/r\d+.*$/u, ''));
  }

  #warn(
    run: string,
    { selector, message }: { message: string; selector: string },
    failedRun?: string,
  ): void {
    const owner = this.#runOwner(run);
    const receiver = failedRun && this.#runOwner(failedRun);
    if (owner) {
      this.problems.push({
        owner: this.#authored.get(owner)!,
        line: 1,
        message: `Unhandled message: ${message}`,
        unhandled: {
          selector,
          receiver: receiver && 'name' in receiver ? receiver.name : undefined,
        },
      });
    }
  }

  get page() {
    return this.project.pages[this.pageIndex]!;
  }

  /** The Object Kind this session declared under `name`. */
  objectKind(name: string): ObjectKind<ScriptOwner> | undefined {
    return this.#kinds.get(name);
  }

  /** Whether a message sent to `owner` meets a Handler on its Message Path. */
  handles(owner: ScriptOwner, message: PlayMessage): boolean {
    const path: ScriptOwner[] = [owner];
    let current = owner;
    while ('kind' in current) {
      current = this.#tree.parentOf(current)!;
      path.push(current);
    }
    if (current !== this.project) {
      path.push(this.project);
    }
    return path.some(
      o => !!o.script && definesHandler(o.script, message, o.scriptSyntax),
    );
  }

  send(owner: ScriptOwner, name: PlayMessage, args: Value[] = []): void {
    if (this.ended || this.navigating) {
      return;
    }
    try {
      this.group.deliver(this.#objects.get(owner)!, { name, args });
    } catch (error) {
      // MailboxFull is the Core's load-shedding exception.
      // eslint-disable-next-line @nkzw/no-instanceof
      if (!(error instanceof MailboxFull)) {
        throw error;
      }
      this.problems.push({
        owner: this.#authored.get(owner)!,
        line: 1,
        message: 'Too many pending messages',
      });
    }
  }

  /**
   * A reader moved a control (#1902): its fields take their new values in
   * Play State, as a Script's writes do but without Fuel, and it sends
   * `change` with them up its Message Path. A field the kind can't set, or
   * a value it refuses, is skipped.
   */
  control(
    element: DeepReadonly<Element>,
    fields: Readonly<Record<string, number | boolean>>,
    /** Whether the page already sent bound parameters to the audio. */
    { applied = false }: { applied?: boolean } = {},
  ): void {
    const properties = kindOf(element).properties;
    const args: Value[] = [];
    for (const [field, value] of Object.entries(fields)) {
      const descriptor = properties[field];
      if (!descriptor?.set || descriptor.validate?.(element, value)) {
        continue;
      }
      try {
        this.#tree.setProperty(element, field, value);
      } catch (error) {
        if (error instanceof TreeError) {
          continue;
        }
        throw error;
      }
      args.push(typeof value === 'number' ? num(value) : bool(value));
      // A bound field sets its target with no Run and no Fuel (#1904).
      const bound = boundChange(this.project, element, field, value);
      if (bound?.kind === 'tempo') {
        this.transport.setTempo(bound.value, this.#lastPump);
      } else if (bound) {
        this.instruments.setParameter(
          bound.instrument,
          bound.parameter,
          bound.value,
          !applied,
        );
      }
    }
    if (args.length) {
      this.send(element, 'change', args);
    }
  }

  /** Whether any Script handles `frame`, so the browser should ask for frames. */
  get wantsFrames(): boolean {
    return !this.ended && this.#frames.size > 0;
  }

  /**
   * Sends `frame` straight to each Script that handles it, never up the
   * Message Path. A Script whose last `frame` Run hasn't ended skips this
   * one; its next `elapsed` covers the time since the one it last got.
   */
  frame(now: bigint): void {
    if (this.ended || this.navigating) {
      return;
    }
    for (const [name, state] of this.#frames) {
      this.performance.frame(name, state.busy);
      if (state.busy) {
        continue;
      }
      const elapsed =
        state.last === undefined
          ? 0
          : Math.round(Number(now - state.last) / 1000);
      state.last = now;
      state.busy = true;
      const done = () => {
        state.busy = false;
      };
      void this.group
        .script(name)!
        .request({ name: 'frame', args: [num(elapsed)] })
        .result.then(done, done);
    }
  }

  /** `:fuel` commands' Fuel Measurements (ADR 0141). */
  readonly fuel = new FuelMeasurements();

  /** How many turns have run, so readers of Script state can skip a repeat. */
  pumps = 0;

  /** One bounded turn; the browser schedules another turn only after yielding. */
  /**
   * `outOfBand` Pumps, run while paused, stay out of the Pump peaks.
   * `advance`, given, continues a Pump the debugger stopped instead of
   * starting one. A Pump that stops returns at once, its result provisional:
   * it finishes, and is accounted, when a later `advance` completes it.
   */
  /** The Play clock at the last Pump, when a bound tempo change takes effect. */
  #lastPump = 0n;

  pump(now: bigint, outOfBand = false, advance?: () => PumpResult) {
    this.#lastPump = now;
    if (!advance && !outOfBand && !this.debugPaused) {
      this.#applyPunches(now);
    }
    if (!advance && !outOfBand) {
      this.#deliverBeats(now);
      if (!this.debugPaused) {
        this.#endWaits(now);
      }
    }
    const result = this.#pump(now, outOfBand, advance);
    if (this.debugPaused || this.ended) {
      return result;
    }
    // Steps go out after the Runs that started or replaced their patterns.
    this.patterns.schedule(now);
    if (result.state !== 'sliced') {
      this.patterns.settle();
      this.#punchedTimes.clear();
    }
    let next = result.nextDeadline;
    for (const due of [
      this.#nextBeatDelivery(),
      this.ended ? undefined : this.transport.nextWaitEnd(),
      this.patterns.nextDeadline(),
      this.ended ? undefined : this.#nextPunch(),
    ]) {
      if (due !== undefined && (next === undefined || due < next)) {
        next = due;
      }
    }
    return next === result.nextDeadline
      ? result
      : { ...result, nextDeadline: next };
  }

  /** The session's one Transport (ADR 0158). */
  readonly transport = new Transport();
  /** Whether the Transport has started on its own, at the first Pump. */
  #transportBegun = false;
  /** Scripts that handle `beat`, by name. */
  #beats = new Set<string>();
  /** Each `beat` Delivery's musical time, while its Run may still call out. */
  #beatTimes = new Map<string, bigint>();

  /** When the next `beat` must be delivered, if any Script handles it. */
  #nextBeatDelivery(): bigint | undefined {
    return this.ended || !this.#beats.size
      ? undefined
      : this.transport.nextDelivery();
  }

  /**
   * Delivers each `beat` due by `now`, one lead ahead of its musical time,
   * straight to every Script that handles it, as `frame` goes (ADR 0156).
   * The Transport starts at the first Pump unless a Script stopped it.
   */
  #deliverBeats(now: bigint): void {
    if (!this.#transportBegun) {
      this.#transportBegun = true;
      this.transport.start(now);
    }
    if (this.ended || this.navigating) {
      return;
    }
    for (const { position, time } of this.transport.due(now)) {
      for (const name of this.#beats) {
        const request = this.group.script(name)!.request({
          name: 'beat',
          args: [num(position.bar), num(position.beat), num(position.count)],
        });
        this.#beatTimes.set(request.id, time);
        void request.result.then(
          () => this.#beatTimes.delete(request.id),
          () => this.#beatTimes.delete(request.id),
        );
      }
    }
  }

  /**
   * A call's musical time: the line its Run's last `wait` in bars or beats
   * ended on, or else the time of the `beat` that started its Run.
   */
  musicalTimeOf(call: {
    readonly delivery?: string;
    readonly runId?: string;
  }): bigint | undefined {
    return (
      (call.runId === undefined ? undefined : this.#runTimes.get(call.runId)) ??
      (call.delivery === undefined
        ? undefined
        : this.#beatTimes.get(call.delivery))
    );
  }

  /** Each Run's musical time, from the line its last musical Wait ended on. */
  #runTimes = new Map<string, bigint>();
  /** Each pending musical Wait's call, so Hush can end its Run. */
  #musicalWaits = new Map<MusicalWait, Call<unknown>>();
  /**
   * The time of the bar each Punched In Script came in on, until the Pump
   * that applied it ends, so its Waits count from that bar (ADR 0166).
   */
  #punchedTimes = new Map<string, bigint>();

  /**
   * The musical clock's `wait` (ADR 0166): `wait 8 bars` ends on the 8th bar
   * line after the Run's musical time, a Punch In's bar, or a lead from now,
   * whichever applies first. It is held while the Transport is stopped.
   */
  #musicalWait(call: Call<unknown>, count: Value): void {
    const quantity = count.asQuantity()!;
    const unit = quantity.unit.startsWith('bar') ? 'bar' : 'beat';
    const transport = this.transport;
    const from = transport.running
      ? transport.countAt(
          this.musicalTimeOf(call) ??
            this.#punchedTimes.get(call.scriptName) ??
            call.now + LEAD_US,
        )
      : undefined;
    const wait = transport.wait(unit, Number(quantity.number.toString()), from);
    this.#musicalWaits.set(wait, call);
    call.signal.addEventListener(
      'abort',
      () => {
        transport.cancel(wait);
        this.#musicalWaits.delete(wait);
      },
      { once: true },
    );
  }

  /**
   * Ends each musical Wait due by `now`, one lead before its line, so the
   * Run resumes in this Pump carrying the line as its musical time.
   */
  #endWaits(now: bigint): void {
    if (this.ended || this.navigating) {
      return;
    }
    for (const { time, wait } of this.transport.endedWaits(now)) {
      const call = this.#musicalWaits.get(wait);
      this.#musicalWaits.delete(wait);
      if (call) {
        this.#runTimes.set(call.runId, time);
        call.answer(nothing);
      }
    }
  }

  #pump(now: bigint, outOfBand: boolean, advance?: () => PumpResult) {
    this.pumps++;
    if (
      this.#closing &&
      (this.#closing.done || now >= this.#closing.deadline)
    ) {
      this.#finishNavigation();
    }
    const result =
      advance?.() ??
      this.group.pump(now, {
        fuelSlice: 1000,
        fuelCap: PUMP_FUEL,
      });
    if (this.debugPaused) {
      return result;
    }
    this.fuel.observe(result.reports);
    this.performance.reports(
      result.reports,
      outOfBand ? undefined : result.fuelUsed,
    );
    this.#releaseDrawings(result);
    const clones = this.#pendingClones;
    this.#pendingClones = [];
    if (!this.ended) {
      this.#load(
        clones.filter(element => {
          const page = this.#tree.pageOf(element);
          return page === this.page || !!page?.palette;
        }),
      );
    }
    for (const report of result.reports) {
      if (report.kind === 'run end' && report.run !== undefined) {
        this.#runTimes.delete(report.run);
      }
      if (
        report.kind !== 'run end' ||
        (report.outcome !== 'errored' && report.outcome !== 'limit fault')
      ) {
        continue;
      }
      const error = report.error?.message ?? `${report.limit} limit reached`;
      const command = report.delivery
        ? this.#commandRequests.get(report.delivery)
        : undefined;
      const generated = report.at
        ? this.#commandUnits.has(report.at.unit)
        : command !== undefined;
      const ownerless = report.script.startsWith(MESSAGE_SCRIPT);
      const rawLine = Math.max(
        1,
        (report.at?.line ?? MESSAGE_FIRST_LINE) -
          (generated || ownerless ? MESSAGE_FIRST_LINE - 1 : 0),
      );
      const line =
        !ownerless && !generated && report.at
          ? mapCompactLine(
              this.#sourceMaps.get(report.at.unit),
              report.at.line,
              report.at.col,
            )
          : rawLine;
      if (command) {
        command.error = `${generated ? '' : `${report.script}: `}line ${line}: ${error}`;
      }
      if (ownerless) {
        this.#messageErrors.set(report.script, `line ${line}: ${error}`);
      }
      if (!ownerless && !generated) {
        const owner = this.#owners.get(report.script);
        if (owner) {
          const library = report.at
            ? this.#librarySources.get(report.at.unit)
            : undefined;
          this.problems.push({
            owner: this.#authored.get(owner) ?? owner,
            line,
            message: error,
            ...(library
              ? { target: { kind: 'library' as const, library } }
              : {}),
          });
        }
      }
    }
    const target = this.#requestedPage;
    this.#requestedPage = undefined;
    if (!this.ended && target !== undefined && target !== this.pageIndex) {
      const cancel = new AbortController();
      const request = this.group.request(
        this.#objects.get(this.page)!,
        { name: 'closePage' },
        { signal: cancel.signal },
      );
      const closing = {
        target,
        deadline: now + 1_000_000n,
        id: request.id,
        cancel,
        done: false,
      };
      this.#closing = closing;
      const complete = () => {
        closing.done = true;
      };
      void request.result.then(complete, complete);
      return { ...result, state: 'sliced' as const };
    }
    if (
      this.#closing &&
      result.reports.some(
        report =>
          (report.kind === 'run end' || report.kind === 'unhandled') &&
          report.delivery === this.#closing!.id,
      )
    ) {
      return { ...result, state: 'sliced' as const };
    }
    if (this.#closing) {
      return {
        ...result,
        nextDeadline:
          result.nextDeadline !== undefined &&
          result.nextDeadline < this.#closing.deadline
            ? result.nextDeadline
            : this.#closing.deadline,
      };
    }
    return result;
  }

  /**
   * Releases held Drawings whose Run has ended, or all of them once the Pump
   * ran out of work rather than Fuel: a Run waiting on time or an answer
   * shows what it drew so far.
   */
  #releaseDrawings(result: Pick<PumpResult, 'reports' | 'state'>): void {
    if (!this.#heldDrawings.size) {
      return;
    }
    if (result.state !== 'sliced') {
      this.#heldDrawings.clear();
      return;
    }
    const ended = new Set<string>();
    for (const report of result.reports) {
      if (report.kind === 'run accounting' && report.state !== 'live') {
        ended.add(report.run);
      }
    }
    for (const [element, run] of this.#heldDrawings) {
      if (ended.has(run)) {
        this.#heldDrawings.delete(element);
      }
    }
  }

  /**
   * Hush (#2002, ADR 0174): every sound and Instrument note stops and every
   * pattern ends, but the session, its Scripts and the Transport go on.
   * Runs waiting in bars or beats are cancelled, so an arrangement doesn't
   * start its next section after the Hush (ADR 0166).
   */
  hush(): void {
    this.sounds.stopAll();
    this.patterns.stopAll();
    this.instruments.stopAll();
    for (const [wait, call] of this.#musicalWaits) {
      this.transport.cancel(wait);
      this.group.script(call.scriptName)?.cancelRun(call.runId);
    }
    this.#musicalWaits.clear();
  }

  stop(now: bigint): void {
    if (this.ended) {
      return;
    }
    if (this.debugPaused) {
      // The Group refuses every call while a Run is stopped, so the stopped
      // Run is abandoned with the session rather than asked to stop.
      this.ended = true;
      this.sounds.stopAll();
      this.patterns.stopAll();
      this.instruments.stopAll();
      this.notices.length = 0;
      return;
    }
    this.ended = true;
    // Stop silences every sound at once, before Scripts are asked to stop
    // (ADR 0086); the Play view's Stop and Escape reach here as they leave.
    this.sounds.stopAll();
    this.patterns.stopAll();
    this.instruments.stopAll();
    this.notices.length = 0;
    this.#closing?.cancel.abort();
    this.#closing = undefined;
    this.#requestedPage = undefined;
    for (const name of this.group.scriptNames()) {
      this.group.script(name)!.stop('Stopped by reader');
    }
    this.pump(now);
    this.performance.stop();
  }
}
