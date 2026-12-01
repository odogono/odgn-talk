import { expect, test } from 'bun:test';
import type { Completion } from '@codemirror/autocomplete';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import { applyOf } from '../src/completion';

// Accepts an item as CodeMirror would, replacing [from, to) with it.
const accept = (
  doc: string,
  item: Parameters<typeof applyOf>[0],
  from: number,
  to: number,
) => {
  let state = EditorState.create({ doc });
  const apply = applyOf(item);
  if (typeof apply === 'function') {
    const view = {
      get state() {
        return state;
      },
      dispatch: (spec: TransactionSpec) => {
        state = state.update(spec).state;
      },
    };
    apply(view as never, { label: item.label } as Completion, from, to);
  } else {
    state = state.update({
      changes: { from, to, insert: apply ?? item.label },
    }).state;
  }
  return { text: state.doc.toString(), head: state.selection.main.head };
};

test('accepting an Operation rewrites the Ask Word too (ADR 0185)', () => {
  const doc = 'ask transport to te';
  expect(
    accept(
      doc,
      {
        label: 'tempo',
        additionalTextEdits: [
          {
            range: {
              start: { line: 0, character: 14 },
              end: { line: 0, character: 16 },
            },
            newText: 'for',
          },
        ],
      },
      17,
      19,
    ),
  ).toEqual({ text: 'ask transport for tempo', head: 23 });
});

test('an item without additional edits keeps the default insertion', () => {
  expect(applyOf({ label: 'now' })).toBeUndefined();
  expect(applyOf({ label: 'x', insertText: 'y' })).toBe('y');
  expect(
    typeof applyOf({ label: 'f', insertText: 'f ${1}', insertTextFormat: 2 }),
  ).toBe('function');
});
