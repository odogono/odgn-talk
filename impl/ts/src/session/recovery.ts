// A Recovery Pause as a REPL shows it, and the offer a `:choose` names
// (chapter 12, ADR 0196). Shared by the Session Host and the CLI debugger.
import type { DebugRecovery } from '../debug';
import type { Location } from '../group';
import { parseEntry } from '../parser';
import type { SyntaxElement } from '../syntax';
import { map, type Value } from '../values';

/** Where something is in a code unit. */
export type At = Pick<Location, 'col' | 'line' | 'unit'>;

/** An uncaught Error as a session prints it: its map without `message` and `at`. */
export const errorText = (error: Value): string =>
  map(
    error.entries().filter(([k]) => k !== 'message' && k !== 'at'),
  ).toString();

/**
 * A Recovery Pause's lines: the Error, raised at `at`, then each offer a
 * Debugger Choice may take, as `name(params)` and where it is declared.
 */
export const recoveryPauseLines = (
  recovery: DebugRecovery,
  at: At,
  where: (at: At) => string = a => `${a.unit}:${a.line}:${a.col}`,
): string[] => [
  `! recovery pause error ${errorText(recovery.error)} at ${where(at)}`,
  ...recovery.offers.map(
    o => `  ${o.name}(${o.params.join(', ')})  ${where(o.at)}`,
  ),
];

/**
 * The offer `:choose` names: `<name>`, or `<name>(<arg>, …)` with each
 * argument's source, split where the parser splits a call's arguments. Null
 * when the source is neither.
 */
export const offerCall = (
  source: string,
): { args: string[]; name: string } | null => {
  const parsed = parseEntry(source, () => false);
  if (parsed.error || parsed.kind !== 'expression') {
    return null;
  }
  let node: SyntaxElement = parsed.tree!.children[0]!;
  while (node.kind === 'node' && node.children.length === 1) {
    node = node.children[0]!;
  }
  if (node.kind === 'token') {
    return node.t === 'word' ? { name: node.v, args: [] } : null;
  }
  const [callee, , list, close] = node.children;
  if (
    node.rule !== 'Call' ||
    callee?.kind !== 'token' ||
    callee.t !== 'word' ||
    (list?.kind === 'node' && (list.rule !== 'ExpressionList' || !close))
  ) {
    return null;
  }
  return {
    name: callee.v,
    args:
      list?.kind === 'node'
        ? list.children
            .filter(c => c.kind === 'node')
            .map(c => source.slice(c.start, c.end).trim())
        : [],
  };
};
