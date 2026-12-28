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
import type { EditorState, Extension } from '@codemirror/state';
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  hoverTooltip,
  keymap,
  type KeyBinding,
} from '@codemirror/view';
import { applyOf, type CompletionItem } from './completion';
import { disposedName, type LspClient } from './lsp-client';
import { positionOf, type Position } from './diagnostics';
import { northtalkCompactLanguage, northtalkLanguage } from './language';
import { northtalkHighlighting, northtalkTheme } from './theme';

// ------------------------------------------------------------- the editor

/** One LSP text edit: `newText` in place of `range`. */
export type TextEdit = {
  newText: string;
  range: { end: Position; start: Position };
};

// An LSP position's offset in `text`, counting lines as the server does.
const offsetIn = (text: string) => {
  const starts = [0];
  for (const ending of text.matchAll(/\r\n|\r|\n/gu)) {
    starts.push(ending.index + ending[0].length);
  }
  return ({ line, character }: Position): number => {
    const start = starts[line];
    if (start === undefined) {
      return text.length;
    }
    const end = line + 1 < starts.length ? starts[line + 1]! : text.length;
    const content = text.slice(start, end).replace(/[\n\r]+$/u, '');
    return start + Math.min(character, content.length);
  };
};

/** The part of `text` an edit replaces. */
export const replacedText = (text: string, edit: TextEdit): string => {
  const offset = offsetIn(text);
  return text.slice(offset(edit.range.start), offset(edit.range.end));
};

/**
 * `text` with `edits` applied; their ranges are all in the original. Lines
 * end at CR, LF or CRLF, as the language server counts them, and the text
 * keeps its own line endings.
 */
export const applyTextEdits = (
  text: string,
  edits: readonly TextEdit[],
): string => {
  const offset = offsetIn(text);
  return edits
    .map(e => ({
      from: offset(e.range.start),
      to: offset(e.range.end),
      insert: e.newText,
    }))
    .sort((a, b) => b.from - a.from)
    .reduce(
      (out, e) => out.slice(0, e.from) + e.insert + out.slice(e.to),
      text,
    );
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
    // A Path key replaces all of the key, past the cursor too.
    const key =
      context.state.sliceDoc(word.from - 1, word.from) === '/'
        ? /^[\p{L}\p{N}_]*/u.exec(
            context.state.sliceDoc(
              context.pos,
              context.state.doc.lineAt(context.pos).to,
            ),
          )![0].length
        : 0;
    return {
      from: word.from,
      ...(key ? { to: context.pos + key } : {}),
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
  // A failed command says so, unless its client was disposed under it.
  const failed = (command: string) => (error: Error) => {
    if (error.name !== disposedName) {
      hooks.references([`${command}: ${error.message}`]);
    }
  };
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
      })
      .catch(failed('Definition'));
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
      )
      .catch(failed('References'));
    return true;
  };
  const { askName, applyEdits } = hooks;
  const rename =
    askName && applyEdits
      ? (view: EditorView) => {
          // The server's edits are for this text; an edit meanwhile
          // would move them, so the rename stops.
          const { doc } = view.state;
          const unchanged = () => {
            if (view.state.doc !== doc) {
              throw new Error('the source changed; press F2 again');
            }
          };
          const position = positionOf(doc, view.state.selection.main.head);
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
              unchanged();
              const edit = await lsp.request<{
                changes: Record<string, TextEdit[]>;
              }>('textDocument/rename', {
                textDocument: { uri },
                position,
                newName,
              });
              unchanged();
              applyEdits(edit.changes);
            })
            .catch(failed('Rename'));
          return true;
        }
      : undefined;
  return [
    lintGutter(),
    history(),
    drawSelection(),
    highlightActiveLine(),
    uri.endsWith('.nt') ? northtalkCompactLanguage : northtalkLanguage,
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
