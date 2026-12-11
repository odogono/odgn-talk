// The Session Host of chapter 12, for a REPL.
export {
  SessionObjects,
  parseEnvelope,
  type Envelope,
  type ObjectReference,
} from './objects';
export {
  MOCK_ARGUMENTS,
  type DebugAction,
  type SourcePlacement,
  SessionHost,
  type Mock,
  type SessionEnvironment,
  type UserPrompt,
  type Waiting,
} from './host';
/** A Recovery Pause as a REPL shows it, and the offer `:choose` names. */
export { errorText, offerCall, recoveryPauseLines } from './recovery';
export {
  parseTranscript,
  replayTranscript,
  writeTranscript,
  type Replayed,
  type ReplayOptions,
  type TranscriptItem,
} from './transcript';
/** `:describe` and `:apropos` over one Script, for hosts without a Session Host. */
export { apropos, describe, scriptNames, type Names } from './describe';
export type { Setup } from '../setup';
/** Each Built-in's call notation and description, for editors. */
export { builtinDocs } from '../generated/builtin-docs';
