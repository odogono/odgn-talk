// A NorthTalk editor for the browser: CodeMirror 6 with NorthTalk
// highlighting and the language server's diagnostics, completion, hover,
// navigation and rename. A page adds its own gutters, marks and
// keys around these extensions.
import {
  autocompletion,
  type CompletionContext,
  type CompletionResult,
} from '@codemirror/autocomplete';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from '@codemirror/commands';
import { lintGutter } from '@codemirror/lint';
import {
  ChangeSet,
  Text,
  type EditorState,
  type Extension,
} from '@codemirror/state';
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  hoverTooltip,
  keymap,
  type KeyBinding,
} from '@codemirror/view';
import { applyOf, type CompletionItem } from './completion';
import type { LspClient } from './lsp-client';
import { offsetOf, positionOf, type Position } from './diagnostics';
import { northtalkLanguage } from './language';
import { northtalkHighlighting, northtalkTheme } from './theme';

// ------------------------------------------------------------- the editor

/** One LSP text edit: `newText` in place of `range`. */
export type TextEdit = {
  newText: string;
  range: { end: Position; start: Position };
};

/** `text` with `edits` applied; their ranges are all in the original. */
export const applyTextEdits = (
  text: string,
  edits: readonly TextEdit[],
): string => {
  const doc = Text.of(text.split('\n'));
  const changes = ChangeSet.of(
    edits.map(e => ({
      from: offsetOf(doc, e.range.start),
      to: offsetOf(doc, e.range.end),
      insert: e.newText,
    })),
    doc.length,
  );
  return changes.apply(doc).toString();
};

export type LanguageHooks = {
  /** Applies a rename's edits, by document URI, all or none. */
  applyEdits?(changes: Record<string, TextEdit[]>): void;
  /**
   * Asks for a rename's new name, starting from `placeholder`; undefined
   * cancels. F2 renames only when a page gives this and `applyEdits`.
   */
  askName?(placeholder: string): Promise<string | undefined>;
  changed(text: string): void;
  /** Go to a location in another document, by URI. */
  goTo(uri: string, line: number, character: number): void;
  references(lines: string[]): void;
  selected?(): void;
};

// The characters after which completion opens by itself: a property, and a
// Path Literal's next key. The server also lists a space, which would open
// it after every word.
const triggers = new Set(['.', '/']);

/** The language server's completions for the document at `uri`. */
export const lspCompletion =
  (uri: string, lsp: LspClient) =>
  async (context: CompletionContext): Promise<CompletionResult | null> => {
    const word = context.matchBefore(/[\p{L}\p{N}_]*/u);
    if (!word) {
      return null;
    }
    const triggered = triggers.has(
      context.state.sliceDoc(word.from - 1, word.from),
    );
    if (word.from === word.to && !context.explicit && !triggered) {
      return null;
    }
    const result = await lsp.request<
      { items?: CompletionItem[] } | CompletionItem[] | null
    >('textDocument/completion', {
      textDocument: { uri },
      position: positionOf(context.state.doc, context.pos),
    });
    const items = Array.isArray(result) ? result : (result?.items ?? []);
    return {
      from: word.from,
      options: items.map(i => {
        const apply = applyOf(i);
        return {
          label: i.label,
          ...(i.detail ? { detail: i.detail } : {}),
          ...(typeof i.documentation === 'string'
            ? { info: i.documentation }
            : {}),
          ...(apply === undefined ? {} : { apply }),
          type:
            i.kind === 3 ? 'function' : i.kind === 14 ? 'keyword' : 'variable',
        };
      }),
    };
  };

/** The language server's hover text at `pos`, or null. */
export const lspHover =
  (uri: string, lsp: LspClient) =>
  async (state: EditorState, pos: number): Promise<string | null> => {
    const result = await lsp.request<{
      contents: { value: string } | string;
    } | null>('textDocument/hover', {
      textDocument: { uri },
      position: positionOf(state.doc, pos),
    });
    if (!result) {
      return null;
    }
    return typeof result.contents === 'string'
      ? result.contents
      : result.contents.value;
  };

/**
 * The editor's NorthTalk extensions for the document at `uri`. A page puts
 * its own gutters and marks before them, and its own keys in `bindings`,
 * which come after the language server's F12, Shift-F12 and, when the page
 * gives `askName` and `applyEdits`, F2.
 */
export const northtalkEditor = (
  uri: string,
  lsp: LspClient,
  hooks: LanguageHooks,
  bindings: readonly KeyBinding[] = [],
): Extension[] => {
  const hoverText = lspHover(uri, lsp);
  const hover = hoverTooltip(async (view, pos) => {
    const value = await hoverText(view.state, pos);
    if (value === null) {
      return null;
    }
    return {
      pos,
      create: () => {
        const dom = document.createElement('div');
        dom.className = 'cm-hover';
        dom.textContent = value;
        return { dom };
      },
    };
  });
  // The commands read only `view.state`, so they run without a DOM.
  const definition = (view: EditorView) => {
    void lsp
      .request<{ range: { start: Position }; uri: string } | null>(
        'textDocument/definition',
        {
          textDocument: { uri },
          position: positionOf(view.state.doc, view.state.selection.main.head),
        },
      )
      .then(location => {
        if (location) {
          hooks.goTo(
            location.uri,
            location.range.start.line,
            location.range.start.character,
          );
        }
      });
    return true;
  };
  const references = (view: EditorView) => {
    void lsp
      .request<{ range: { start: Position }; uri: string }[] | null>(
        'textDocument/references',
        {
          textDocument: { uri },
          position: positionOf(view.state.doc, view.state.selection.main.head),
          context: { includeDeclaration: true },
        },
      )
      .then(locations =>
        hooks.references(
          (locations ?? []).map(
            l =>
              `${decodeURIComponent(l.uri.replace(/^.*\//u, ''))}:${l.range.start.line + 1}:${l.range.start.character + 1}`,
          ),
        ),
      );
    return true;
  };
  const { askName, applyEdits } = hooks;
  const rename =
    askName && applyEdits
      ? (view: EditorView) => {
          const position = positionOf(
            view.state.doc,
            view.state.selection.main.head,
          );
          void lsp
            .request<{ placeholder: string } | null>(
              'textDocument/prepareRename',
              { textDocument: { uri }, position },
            )
            .then(async prepared => {
              if (!prepared) {
                return;
              }
              const newName = await askName(prepared.placeholder);
              if (!newName || newName === prepared.placeholder) {
                return;
              }
              const edit = await lsp.request<{
                changes: Record<string, TextEdit[]>;
              }>('textDocument/rename', {
                textDocument: { uri },
                position,
                newName,
              });
              applyEdits(edit.changes);
            })
            .catch((error: Error) =>
              hooks.references([`Rename: ${error.message}`]),
            );
          return true;
        }
      : undefined;
  return [
    lintGutter(),
    history(),
    drawSelection(),
    highlightActiveLine(),
    northtalkLanguage,
    northtalkHighlighting,
    northtalkTheme,
    autocompletion({ override: [lspCompletion(uri, lsp)] }),
    hover,
    keymap.of([
      { key: 'F12', run: definition },
      { key: 'Shift-F12', run: references },
      ...(rename ? [{ key: 'F2', run: rename }] : []),
      ...bindings,
      indentWithTab,
      ...defaultKeymap,
      ...historyKeymap,
    ]),
    EditorView.updateListener.of(update => {
      if (update.selectionSet) {
        hooks.selected?.();
      }
      if (update.docChanged) {
        hooks.changed(update.state.doc.toString());
      }
    }),
  ];
};
