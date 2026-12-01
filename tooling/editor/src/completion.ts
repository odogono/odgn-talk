// Turns a language server's completion item into CodeMirror's `apply`, so
// that accepting it also makes the item's `additionalTextEdits`, such as the
// Ask Word rewrite that accepting an `ask`'s Operation needs (ADR 0185).
import {
  type Completion,
  pickedCompletion,
  snippet,
} from '@codemirror/autocomplete';
import type {
  ChangeSpec,
  EditorState,
  TransactionSpec,
} from '@codemirror/state';
import { offsetOf, type Position } from './diagnostics';

export type CompletionItem = {
  additionalTextEdits?: {
    newText: string;
    range: { end: Position; start: Position };
  }[];
  detail?: string;
  documentation?: string;
  insertText?: string;
  insertTextFormat?: number;
  kind?: number;
  label: string;
};

type Apply = Exclude<Completion['apply'], undefined>;
type View = {
  dispatch(spec: TransactionSpec): void;
  readonly state: EditorState;
};

// The LSP's only snippet field is `${1}`, CodeMirror's `${}`.
const snippetOf = (text: string) =>
  snippet(text.replaceAll(/\$\{\d+\}/gu, '${}'));

/**
 * The `apply` for an item, or undefined when CodeMirror's default, inserting
 * the label, is enough. Additional edits are made in the same transaction as
 * the insertion, so one undo takes both back.
 */
export const applyOf = (item: CompletionItem): Apply | undefined => {
  const edits = item.additionalTextEdits ?? [];
  const snippetText =
    item.insertTextFormat === 2 && item.insertText !== undefined
      ? item.insertText
      : undefined;
  if (!edits.length) {
    return snippetText !== undefined ? snippetOf(snippetText) : item.insertText;
  }
  return (view: View, completion: Completion, from: number, to: number) => {
    const changes: ChangeSpec[] = edits.map(e => ({
      from: offsetOf(view.state.doc, e.range.start),
      to: offsetOf(view.state.doc, e.range.end),
      insert: e.newText,
    }));
    if (snippetText !== undefined) {
      // A snippet places its own fields, so the edits go first and the
      // snippet is applied where its range has moved to.
      const set = view.state.changes(changes);
      view.dispatch({ changes: set, userEvent: 'input.complete' });
      snippetOf(snippetText)(
        view as never,
        completion,
        set.mapPos(from, -1),
        set.mapPos(to, 1),
      );
      return;
    }
    const insert = item.insertText ?? item.label;
    const set = view.state.changes([...changes, { from, to, insert }]);
    view.dispatch({
      changes: set,
      selection: { anchor: set.mapPos(to, 1) },
      annotations: pickedCompletion.of(completion),
      userEvent: 'input.complete',
      scrollIntoView: true,
    });
  };
};
