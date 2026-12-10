// `unreachable-catch` (#2474): in one `try`, an ordinary catch-all, a bare
// name or `_` with no Guard, accepts every Error, so no later catch of that
// `try` is ever tested. A Recovery Catch is never a catch-all, since it may
// decline. Only the same `try` is checked: a catch-all in a called function
// is a deliberate barrier (ADR 0060), which hover reports instead.
import type { SemanticElement, SemanticNode, SourceSpan } from '@northtalk/ts';
import { tryParts } from './offers';

type Emit = (
  id: 'unreachable-catch',
  span: SourceSpan,
  params: Record<string, string | number>,
) => void;

// A catch-all's Pattern is one Name or `_`: its first leaf.
const leafText = (e: SemanticElement | undefined): string => {
  while (e?.kind === 'node') {
    e = e.children[0];
  }
  return e?.text ?? '_';
};

/** Warn on each catch of `root`'s `try`s after a same-`try` catch-all. */
export const lintCatches = (root: SemanticNode, emit: Emit) => {
  const work: SemanticNode[] = [root];
  while (work.length) {
    const node = work.pop()!;
    if (node.rule === 'Try') {
      const { catches } = tryParts(node);
      const first = catches.findIndex(c => c.catchAll);
      const pattern = leafText(catches[first]?.pattern);
      for (const later of first >= 0 ? catches.slice(first + 1) : []) {
        // The head: `catch` through its Pattern, `before unwind` and Guard,
        // up to the body Block.
        const bodyAt = later.body
          ? node.children.indexOf(later.body)
          : undefined;
        const head = node.children
          .slice(later.index, bodyAt)
          .filter(c => c.span.start < later.end);
        emit(
          'unreachable-catch',
          {
            ...head[0]!.span,
            end: Math.max(...head.map(c => c.span.end)),
          },
          { pattern },
        );
      }
    }
    for (const c of node.children) {
      if (c.kind === 'node') {
        work.push(c);
      }
    }
  }
};
