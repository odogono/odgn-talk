import { map, nothing, text, type Value } from './values';

// The catalogue is deliberately open to the later embedding implementation.
export type HostErrorCode =
  | 'clock backwards'
  | 'parent cycle'
  | 'duplicate object id'
  | 'name reused'
  | 'reload busy'
  | 'reentrant call'
  | 'wrong group'
  | 'library mismatch'
  | 'reserved name'
  | 'not adoptable'
  | 'invalid value'
  | 'invalid save'
  | 'save mismatch'
  | 'unknown call'
  | 'state too large'
  | 'effects pending'
  | 'effect state unknown'
  | 'invalid checkpoint'
  | 'target retired'
  | 'unknown broadcast ancestry';

export class HostError extends Error {
  constructor(
    readonly code: HostErrorCode,
    message: string = code,
  ) {
    super(message);
    this.name = 'HostError';
  }
}

export const invalidValue: (message: string) => never = message => {
  throw new HostError('invalid value', message);
};

/** A load-time diagnostic, or the first syntax error, as a LoadError carries it. */
export type LoadDiagnostic = {
  code: string;
  col: number;
  /**
   * The end of its range, exclusive, in the same unit and units as `line` and
   * `col`: the end of the token there, or `line`/`col` for an empty range
   * (chapter 2, Syntax errors).
   */
  endCol: number;
  endLine: number;
  line: number;
  message: string;
  unit: string;
};
/** A rejected Load (chapter 9): its diagnostics, in order. */
export class LoadError extends Error {
  constructor(readonly diagnostics: readonly LoadDiagnostic[]) {
    super(diagnostics.map(d => `${d.code} at ${d.line}:${d.col}`).join(', '));
    this.name = 'LoadError';
  }
}

/** Load shedding at a Delivery's call, not a bug (chapter 9, Deliveries). */
export class MailboxFull extends Error {
  override name = 'MailboxFull';
}

/** Why a `send failed` came with no answer (ADR 0033, chapter 9). */
export type SendFailedReason =
  | 'errored'
  | 'limit fault'
  | 'cancelled'
  | 'unhandled'
  | 'dropped'
  | 'stopped'
  | 'function gone'
  | 'effect failed';

/**
 * A Script-level error as the Host sees it, such as a Request's `send failed`
 * or a `run end`'s error. Its `data` is a map, or Nothing. A `send failed`
 * also carries its `reason` from `data`.
 */
export class ScriptError extends Error {
  readonly reason: SendFailedReason | undefined;
  constructor(
    readonly code: string,
    message: string,
    readonly data: Value = nothing,
  ) {
    super(message);
    this.name = 'ScriptError';
    this.reason =
      code === 'send failed'
        ? (data.get('reason').asText() as SendFailedReason | undefined)
        : undefined;
  }
}

/**
 * The rejection of a Request whose receiver's Run ended without answering.
 * An `errored` Run's error map rides as `error` (chapter 6).
 */
export const sendFailed = (
  reason: SendFailedReason,
  error?: Value | null,
): ScriptError =>
  new ScriptError(
    'send failed',
    `No answer came: the receiver's Run ended ${reason}`,
    map([
      ['reason', text(reason)],
      ...(error ? [['error', error] as [string, Value]] : []),
    ]),
  );

/** A Run's error map as the Host reads it: its code, text message and data. */
export const scriptError = (error: Value): ScriptError => {
  const message = error.get('message');
  const textMessage = message.kind === 'text';
  return new ScriptError(
    error.get('code').asText() ?? '',
    textMessage ? message.asText()! : '',
    map(
      error
        .entries()
        .filter(([k]) => k !== 'code' && !(k === 'message' && textMessage)),
    ),
  );
};

// What the Host did wrong, for a `call failed` report's detail. Its wording
// is outside parity (chapter 9).
export const hostDetail = (error: unknown): string =>
  error instanceof Error
    ? `${error.name}: ${error.message}`
    : `the Host threw ${typeof error === 'symbol' ? error.toString() : String(error)}`;
