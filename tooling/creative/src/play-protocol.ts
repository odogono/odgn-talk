// What the page and the Play worker say to each other (#1225). The page sends
// requests through the worker supervisor; the worker answers each one, and
// pushes Play State changes and sound commands unasked. Everything here is
// plain data, so it crosses `postMessage` as it is.
import type { CanvasCommand } from '@northtalk/tooling/canvas';
import { type PerformanceSnapshot } from './performance';
import { type ReaderArg } from './pointer';
import { type LoadedMessageTarget } from './message-script';
import {
  type Asset,
  type Element,
  type InstrumentParameterValue,
  type PageAlignX,
  type PageAlignY,
  type Project,
  type RichText,
} from './model';
import { type AudioReading } from './audio-clock';
import {
  type PlayMessage,
  type PunchReply,
  type UserNotice,
  type UserPrompt,
} from './play';
import {
  type VariableScript,
  type VariableValue,
  type Watch,
  type WatchResult,
} from './variables';

/** Element messages the page sends for reader input. */
export type ReaderMessage = Extract<
  PlayMessage,
  | 'click'
  | 'pointerEnter'
  | 'pointerLeave'
  | 'pointerHeld'
  | 'keyDown'
  | 'keyUp'
>;

/** A reader's answer to a prompt; Nothing when dismissed. */
export type PromptAnswer = boolean | string | readonly string[] | undefined;

export type PlayRequest =
  | {
      /** The page's audio clock, when the session has Instruments (ADR 0156). */
      audioClock?: AudioReading;
      /**
       * The session's end of its channel to the Instrument worklet, which
       * takes each InstrumentMessage straight from the worker (ADR 0156).
       */
      instrumentPort?: MessagePort;
      kind: 'open';
      pageIndex: number;
      performanceEpoch?: number;
      project: Project;
      seed: bigint;
      session: number;
      /** The hashes of the Project Add-ons the reader trusts (ADR 0162). */
      trustedAddOns?: string[];
    }
  | {
      /**
       * Whether the page sent the bound parameters to the audio itself, so
       * the worker only records them (#1904).
       */
      applied?: boolean;
      /** A control's new field values (#1902). */
      fields: Record<string, number | boolean>;
      kind: 'control';
      pageIndex: number;
      session: number;
      target: string;
    }
  | {
      args?: ReaderArg[];
      kind: 'send';
      message: ReaderMessage;
      pageIndex: number;
      session: number;
      /** An Element's name on that Page, or absent for the Page itself. */
      target?: string;
    }
  | { kind: 'frame'; session: number }
  /**
   * An authored edit of an Instrument Parameter in the Instruments window
   * during Play (#2081), recorded as a bound control's is; `applied` as for
   * `control`.
   */
  | {
      applied?: boolean;
      instrument: string;
      kind: 'instrumentParameter';
      parameter: string;
      session: number;
      value: InstrumentParameterValue;
    }
  /** Hush (#2002, ADR 0174): silence every sound and stop every pattern. */
  | { kind: 'hush'; session: number }
  /** The reader opens or closes a Palette's window (#1903). */
  | { kind: 'palette'; name: string; open: boolean; session: number }
  | { epoch: number; kind: 'performance'; session: number }
  | {
      /** The mirror's count of reader edits, which views echo back. */
      edit: number;
      kind: 'text';
      name: string;
      pageIndex: number;
      richText: RichText;
      session: number;
    }
  | {
      kind: 'answer';
      prompt: number;
      session: number;
      value: PromptAnswer;
    }
  | { kind: 'message'; session: number; target?: number; text: string }
  | { error?: string; kind: 'soundEnded'; voice: number }
  /** A fresh reading of the page's audio clock (ADR 0156). */
  | { kind: 'audioClock'; reading: AudioReading; session: number }
  | { kind: 'inspect'; session: number }
  | { kind: 'variables'; session: number }
  /** Replaces the Watches, which are evaluated only while paused (ADR 0129). */
  | { kind: 'watches'; session: number; watches: Watch[] }
  | { kind: 'stop'; session: number }
  /**
   * A Statement Step of the Run stopped at a Breakpoint (ADR 0147). The
   * session stays paused, at the next stop or once the Run has moved on.
   */
  | { kind: 'statementStep'; session: number; step: StatementStep }
  /**
   * Chooses the stopped Run's frame, innermost first, that Watches and the
   * Message Box run in (ADR 0147).
   */
  | { frame: number; kind: 'selectFrame'; session: number }
  /** Replaces the Breakpoints (ADR 0147). */
  | { breakpoints: BreakpointView[]; kind: 'breakpoints'; session: number }
  /** Whether an uncaught Script error stops its Run as a Breakpoint does. */
  | { kind: 'pauseOnErrors'; on: boolean; session: number }
  /**
   * Whether a Run that would end `errored` while Recovery Offers remain
   * stops in a Recovery Pause (ADR 0196).
   */
  | { kind: 'recoveryPause'; on: boolean; session: number }
  /**
   * A Debugger Choice at the Recovery Pause: an offer, its arguments as
   * expressions run in the innermost frame (ADR 0196), or `unwind` to
   * decline. A refused choice keeps the pause, its reason in `recovery`.
   */
  | { args: string[]; kind: 'chooseOffer'; name: string; session: number }
  | { kind: 'unwind'; session: number }
  /**
   * Pause, Resume and Step act on the session's Play clock (ADR 0128).
   * Resume also continues a Run stopped at a Breakpoint; Step is refused
   * while one is stopped.
   */
  | { kind: 'pause' | 'resume' | 'step'; session: number }
  /**
   * Punches In the authored source of the Script or Library at `place`
   * (ADR 0157); answered with a `punchIn` reply.
   */
  | { kind: 'punchIn'; place: SourcePlace; session: number; source: string };

/** A prompt as the page shows it; its answer names the prompt's id. */
export type PromptView = UserPrompt & { id: number };

/**
 * A Script, by its owner's editor id (`ownerId`; the Project is 0), or a
 * Library, by its id. Ids come from one editor counter, so they never clash
 * across kinds, and survive the Project's copy to the worker.
 */
export type SourcePlace = { id: number; kind: 'library' | 'script' };

/** Step In, Step Over or Step Out. */
export type StatementStep = 'in' | 'over' | 'out';

/** A Breakpoint: a line, from 1, of the Script or Library at `place`. */
export type BreakpointView = { line: number; place: SourcePlace };

/** One frame of a stopped Run, innermost first. */
export type FrameView = {
  /** The Handler and the Script it is in, as the author knows them. */
  label: string;
  line: number;
  locals: [string, VariableValue][];
  /** Absent for code an author cannot open, as a Message Box line. */
  place?: SourcePlace;
};

/** A Recovery Offer a Debugger Choice can take, with its parameter names. */
export type OfferView = {
  /** Where its `offer` is declared, as the author knows it. */
  label: string;
  line: number;
  name: string;
  params: string[];
  /** Absent for code an author cannot open. */
  place?: SourcePlace;
};

/**
 * A Recovery Pause (ADR 0196): the eligible offers, which of the Run's
 * Recovery Pauses it is, from 1, and why the last choice was refused, if it
 * was.
 */
export type RecoveryView = {
  offers: OfferView[];
  pause: number;
  refused?: string;
};

/** What the offers strip asks for: an offer with its argument expressions, or Unwind. */
export type RecoveryChoice =
  { args: string[]; name: string; unwind?: undefined } | { unwind: true };

/**
 * A Run stopped at a Breakpoint, partway through a Statement Step, before
 * an uncaught error, given by `error`, unwinds, or in a Recovery Pause,
 * given by `recovery`.
 */
export type StoppedRun = {
  error?: string;
  frames: FrameView[];
  recovery?: RecoveryView;
  run: string;
};

/** A Script problem, its owner given by `ownerId`; a Library's by its id. */
export type ProblemView = {
  line: number;
  message: string;
  owner: number;
  target?: { id: number; kind: 'library' };
};

/**
 * A Drawing's change: its whole list after a reset, else the commands added
 * since the last one sent. `owner` is an authored Canvas's `ownerId`, so the
 * page can commit it on return to Edit.
 */
export type DrawingView = {
  commands: CanvasCommand[];
  name: string;
  owner?: number;
  pageIndex: number;
  reset: boolean;
};

/**
 * A Palette as the page draws it in its window (#1903): every Element,
 * sent whole whenever any of it changes, since Palettes are small.
 */
/**
 * The Transport as Browse's clock shows it: the tempo and time signature,
 * and while it runs the fractional beat count when the view was made, from
 * which the page counts on by the tempo. The count is from the bar line the
 * time signature took effect on, `bar` bars after bar 1 (ADR 0166).
 */
export type TransportView = {
  bar?: number;
  beatsPerBar: number;
  count?: number;
  tempo: number;
};

export type PaletteView = {
  background: string;
  elements: { element: Element; shown: boolean }[];
  height: number;
  name: string;
  /** Whether its window is open. */
  open: boolean;
  /** Its place in the Project's `pages`, as reader input names it. */
  pageIndex: number;
  title: string;
  width: number;
};

/**
 * Play State for the page to draw. `full` views carry every Element of the
 * showing Page; others carry only the Elements that changed, and `order`
 * drops the ones that went. Groups arrive without their members, which have
 * their own entries.
 */
export type PlayView = {
  designWidth: number;
  /** Drawings arrive here, never in `elements` (ADR 0116). */
  drawings: DrawingView[];
  /** `edit` is the last reader edit the worker applied to that Element. */
  elements: { edit?: number; element: Element; shown: boolean }[];
  /** Whether the session has ended; a Stopped Run is `stoppedRun`. */
  ended: boolean;
  full: boolean;
  /** Elements a held press reports to, each frame, with `pointerHeld`. */
  heldElements: string[];
  /**
   * Every Instrument's parameters as they play, by Instrument name, for the
   * Instruments window (#2081); absent when unchanged since the last view.
   */
  instruments?: Record<string, Record<string, InstrumentParameterValue>>;
  /** Loaded Script contexts, sent only when their identities change. */
  messageTargets?: LoadedMessageTarget[];
  navigating: boolean;
  notices: UserNotice[];
  /** The showing Page's Elements by name, in draw order; absent if unchanged. */
  order?: string[];
  page: {
    alignX?: PageAlignX;
    alignY?: PageAlignY;
    background: string;
    height: number;
    name: string;
  };
  /** Whether the Page's Message Path handles each key message. */
  pageHandles: { keyDown: boolean; keyUp: boolean };
  pageIndex: number;
  /** The Palettes that changed since the last view; all of them when full. */
  palettes?: PaletteView[];
  /** Whether the session is paused: no time passes and reader input is dropped. */
  paused: boolean;
  problems: ProblemView[];
  prompt: PromptView | undefined;
  session: number;
  /** The Run a Breakpoint stopped, while the session is paused there. */
  stoppedRun?: StoppedRun;
  /** The Transport's tempo, and where it is while running, for Browse's clock (#2002). */
  transport?: TransportView;
  wantsFrames: boolean;
};

/**
 * A Pattern Event for the Playing Highlight (#2176): the `ownerId` of the
 * Script that owns it, its pattern text, the event's
 * characters in that text, and when it sounds and ends in audio time.
 */
export type PatternEventView = {
  at: number;
  /** The pattern's cycle it falls in (#2181). */
  cycle: number;
  end: number;
  from: number;
  owner: number;
  text: string;
  to: number;
};

export type PlayResponse =
  | { kind: 'performance'; session: number; snapshot: PerformanceSnapshot }
  | { events: PatternEventView[]; kind: 'patternEvents'; session: number }
  | ({ kind: 'view' } & PlayView)
  | { asset: Asset; kind: 'play'; loop: boolean; voice: number }
  | { kind: 'stopSound'; voice: number }
  | { kind: 'done' }
  | {
      error?: string;
      kind: 'message';
      source?: string;
      text?: string;
      value?: VariableValue;
    }
  /** The Group's inspection as JSON, big integers as strings. */
  | { inspection: string; kind: 'inspection' }
  /** The Variables window's Scripts; absent if no Pump ran since last asked. */
  | { kind: 'variables'; scripts?: VariableScript[] }
  /**
   * Watch results that changed, pushed unasked. `pageChanged` is set when the
   * Watches' Pump changed the Page.
   */
  | {
      kind: 'watches';
      pageChanged?: boolean;
      results: WatchResult[];
      session: number;
    }
  /** How a Punch In was taken; `notLoaded` when Play has stopped. */
  | { kind: 'punchIn'; reply: PunchReply }
  /** What every pending request gets when the worker is ended. */
  | { kind: 'ended' };
