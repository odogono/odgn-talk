import type { TokType } from './lexer';
import type { SyntaxRule } from './syntax';

/** Half-open UTF-16 offsets, with a 1-based Unicode scalar start position. */
export type SourceSpan = {
  col: number;
  end: number;
  line: number;
  start: number;
};
export type BindingKind =
  | 'local'
  | 'parameter'
  | 'script variable'
  | 'constant'
  | 'function'
  | 'handler'
  | 'object'
  | 'builtin constant'
  | 'builtin function';
export type ExportKind = 'constant' | 'function' | 'handler';
/** Argument counts accepted by a statically named function. */
export type FunctionContract = {
  required: number;
  total: number;
  /** Takes any number of arguments past `required`. */
  variadic?: boolean;
};
export type LibraryExport =
  | ExportKind
  | {
      contract?: FunctionContract;
      kind: ExportKind;
      maySuspend?: boolean;
      /** A Constant declared with `shape` (ADR 0168). */
      shape?: boolean;
    };
export type Binding = {
  contract?: FunctionContract;
  id: number;
  importedFrom?: { library: string; name: string };
  initial: 'nothing' | 'parameter' | 'declaration';
  kind: BindingKind;
  name: string;
  scope: number;
  /** A Constant declared with `shape`, which `is a` may name (ADR 0168). */
  shape?: boolean;
  span: SourceSpan | null;
};
export type SemanticScope = {
  bindings: readonly Binding[];
  captures: readonly Binding[];
  id: number;
  kind: 'unit' | 'handler' | 'function' | 'lambda';
  parent: number | null;
};
export type NameRole =
  | 'declaration'
  | 'binding'
  | 'capture'
  | 'value'
  | 'call'
  | 'write'
  | 'binary size'
  | 'command'
  | 'message'
  | 'offer'
  | 'grant'
  | 'receiver'
  | 'import'
  | 'library';
export type SemanticName = {
  binding: Binding | null;
  kind: 'name';
  role: NameRole;
  span: SourceSpan;
  text: string;
};
export type SemanticToken = {
  kind: 'token';
  raw: string;
  span: SourceSpan;
  text: string;
  type: Exclude<TokType, 'nl' | 'eof' | 'error'>;
};
/** Production/operator structure is retained for lowering; trivia is omitted. */
export type SemanticNode = {
  children: readonly SemanticElement[];
  kind: 'node';
  rule: SyntaxRule;
  scope: number;
  span: SourceSpan;
};
export type SemanticElement = SemanticNode | SemanticName | SemanticToken;
/**
 * The construct a top-level `Declaration` holds, inside its own wrapper and
 * the second one `private` adds. A Constant, Shape or Script Variable has no
 * node of its own, so its `Declaration` is given back.
 */
export const declared = (node: SemanticNode): SemanticNode => {
  let current = node;
  while (current.rule === 'Declaration') {
    const [first, second] = current.children;
    const inner =
      first?.kind === 'token' && first.text === 'private' ? second : first;
    if (inner?.kind !== 'node') {
      break;
    }
    current = inner;
  }
  return current;
};
/**
 * The `tell` block lines the checker called as `tell`, because their
 * Operation is fire-and-forget (ADR 0063). Every other line is an `ask`.
 */
export const toldLines = new WeakSet<SemanticNode>();
/**
 * The Command Calls the checker resolved to Host Commands, by their
 * `SimpleStatement`, with the Grant and Operation each calls (ADR 0094). One
 * that is also in `toldLines` is called as `tell`; any other as `ask`.
 */
/**
 * The declared position of each argument of an Operation call whose labels
 * leave out an Optional argument before a later one, by the call's node
 * (ADR 0160). Every position not listed is passed as Nothing.
 */
export const argumentPositions = new WeakMap<SemanticNode, number[]>();
export const hostCommands = new WeakMap<
  SemanticNode,
  { grant: string; operation: string }
>();
export type SemanticTree = {
  /**
   * Each Host Command call, as `offset grant.operation tell|ask`, in source
   * order. Resolution depends on the Grants, so it joins the compile cache key.
   */
  commands?: readonly string[];
  /** Each top-level declaration's Declaration Documentation, in source order. */
  docs?: readonly string[];
  /** The unit's Handlers that may suspend (chapter 5, Suspension Points). */
  maySuspend?: readonly string[];
  root: SemanticNode;
  scopes: readonly SemanticScope[];
};
