// The LSP client and the editor's language-server features, against the
// tooling stack's real language server in this thread (#2405). No DOM: the
// commands run on an EditorState behind a minimal view.
import { expect, test } from 'bun:test';
import {
  CompletionContext,
  type CompletionResult,
} from '@codemirror/autocomplete';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import { keymap, type EditorView } from '@codemirror/view';
import type { LspDiagnostic } from '@northtalk/tooling/lsp';
import {
  applyTextEdits,
  lspCompletion,
  lspHover,
  northtalkEditor,
  type LanguageHooks,
  type TextEdit,
} from '../src/editor';
import { LspClient } from '../src/lsp-client';
import type { ToLsp } from '../src/lsp-protocol';
import { inProcessTransport, type LspTransport } from '../src/lsp-transport';

const uri = 'test:///a.talk';

// The in-process server, recording what the client sends.
const client = () => {
  const transport = inProcessTransport();
  const sent: ToLsp[] = [];
  let disposed = false;
  const spy: LspTransport = {
    send: message => {
      sent.push(message);
      transport.send(message);
    },
    onMessage: listener => transport.onMessage(listener),
    dispose: () => {
      disposed = true;
      transport.dispose();
    },
  };
  return { lsp: new LspClient(spy), sent, disposed: () => disposed };
};

// The next diagnostics the server publishes for `uri`.
const nextDiagnostics = (lsp: LspClient, at = uri) =>
  new Promise<LspDiagnostic[]>(resolve => {
    const stop = lsp.diagnostics(at, diagnostics => {
      stop();
      resolve(diagnostics);
    });
  });

// An open document, its state at `¦`, and a view the commands can run on.
const opened = (source: string, hooks: Partial<LanguageHooks> = {}) => {
  const { lsp } = client();
  const doc = source.replace('¦', '');
  lsp.open(uri, doc);
  let state = EditorState.create({
    doc,
    selection: { anchor: Math.max(0, source.indexOf('¦')) },
    extensions: northtalkEditor(uri, lsp, {
      changed: () => {},
      goTo: () => {},
      references: () => {},
      ...hooks,
    }),
  });
  const view = {
    get state() {
      return state;
    },
    dispatch: (spec: TransactionSpec) => {
      state = state.update(spec).state;
    },
  } as unknown as EditorView;
  const key = (name: string) =>
    state
      .facet(keymap)
      .flat()
      .find(binding => binding.key === name);
  return { lsp, state, view, key };
};

test('diagnostics reach only the listeners for their document', async () => {
  const { lsp } = client();
  const other: LspDiagnostic[][] = [];
  lsp.diagnostics('test:///b.talk', d => other.push(d));
  const heard = nextDiagnostics(lsp);
  lsp.open(uri, 'on go\n  put\nend go\n');
  expect((await heard).length).toBeGreaterThan(0);
  expect(other).toEqual([]);

  // A removed listener hears nothing more.
  const removed: LspDiagnostic[][] = [];
  lsp.diagnostics(uri, d => removed.push(d))();
  const fixed = nextDiagnostics(lsp);
  lsp.change(uri, 'on go\nend go\n');
  expect(await fixed).toEqual([]);
  expect(removed).toEqual([]);
});

test('configure sends a configuration only when it changes', () => {
  const { lsp, sent } = client();
  lsp.configure({ manifest: null });
  lsp.configure({ manifest: null });
  lsp.configure({ manifest: null, fuelFrame: 10 });
  expect(sent.filter(m => m.t === 'configure')).toHaveLength(2);
});

test('dispose rejects waiting requests and stops the transport', async () => {
  const { lsp, sent, disposed } = client();
  const waiting = lsp.request('shutdown', null);
  lsp.dispose();
  await expect(waiting).rejects.toThrow('LSP client disposed');
  expect(disposed()).toBe(true);
  await expect(lsp.request('shutdown', null)).rejects.toThrow(
    'LSP client disposed',
  );
  const count = sent.length;
  lsp.notify('initialized', {});
  lsp.open(uri, '');
  expect(sent).toHaveLength(count);
});

const complete = async (source: string, explicit = false) => {
  const { lsp, state } = opened(source);
  return (await lspCompletion(
    uri,
    lsp,
  )(
    new CompletionContext(state, state.selection.main.head, explicit),
  )) as CompletionResult | null;
};

test('`/` opens Path Literal key completion by itself', async () => {
  const result = await complete(
    'on go\n  put {alpha: 1, beta: 2} at /¦ into x\nend go\n',
  );
  expect(result?.options.map(o => o.label)).toEqual(['alpha', 'beta']);

  // A partly typed key replaces from the key's start.
  const source = 'on go\n  put {alpha: 1, beta: 2} at /al¦ into x\nend go\n';
  const typed = await complete(source);
  expect(typed?.from).toBe(source.indexOf('/al') + 1);
});

test('a Path key replaces the whole key, past the cursor', async () => {
  const source = 'on go\n  put {alpha: 1, beta: 2} at /al¦pha into x\nend go\n';
  const result = await complete(source);
  expect(result?.from).toBe(source.indexOf('/al') + 1);
  expect(result?.to).toBe(source.indexOf(' into x') - 1);
});

test('a space alone does not open completion; asking does', async () => {
  expect(await complete('on go\n  put ¦\nend go\n')).toBeNull();
  const asked = await complete('on go\n  put ¦\nend go\n', true);
  expect(asked?.options.length).toBeGreaterThan(0);
});

test('hover shows the language server text', async () => {
  const { lsp, state } = opened(
    '--| Doubles n.\nfunction double n\n  return n * 2\nend double\non go\n  put dou¦ble(2) into x\nend go\n',
  );
  const text = await lspHover(uri, lsp)(state, state.selection.main.head);
  expect(text).toContain('Doubles n.');
});

test('F12 goes to the definition and Shift-F12 lists references', async () => {
  const went = Promise.withResolvers<[string, number, number]>();
  const listed = Promise.withResolvers<string[]>();
  const { view, key } = opened(
    'on go\n  put 1 into total\n  put tot¦al into y\nend go\n',
    {
      goTo: (...at) => went.resolve(at),
      references: lines => listed.resolve(lines),
    },
  );
  expect(key('F12')!.run!(view)).toBe(true);
  expect(await went.promise).toEqual([uri, 1, 13]);
  expect(key('Shift-F12')!.run!(view)).toBe(true);
  expect(await listed.promise).toEqual(['a.talk:2:14', 'a.talk:3:7']);
});

test('F2 asks for a name and applies the rename through the hooks', async () => {
  const source = 'on go\n  put 1 into total\n  put tot¦al into y\nend go\n';
  const applied = Promise.withResolvers<Record<string, TextEdit[]>>();
  const asked: string[] = [];
  const { view, key } = opened(source, {
    askName: async placeholder => {
      asked.push(placeholder);
      return 'sum';
    },
    applyEdits: changes => applied.resolve(changes),
  });
  expect(key('F2')!.run!(view)).toBe(true);
  const changes = await applied.promise;
  expect(asked).toEqual(['total']);
  expect(Object.keys(changes)).toEqual([uri]);
  expect(applyTextEdits(source.replace('¦', ''), changes[uri]!)).toBe(
    'on go\n  put 1 into sum\n  put sum into y\nend go\n',
  );
});

test('F2 is not bound without askName and applyEdits', () => {
  expect(opened('on go\nend go\n').key('F2')).toBeUndefined();
  expect(
    opened('on go\nend go\n', { askName: async () => 'x' }).key('F2'),
  ).toBeUndefined();
});

test('a cancelled name applies nothing', async () => {
  let applied = false;
  const asked = Promise.withResolvers<void>();
  const { view, key } = opened('on go\n  put 1 into tot¦al\nend go\n', {
    askName: async () => {
      asked.resolve();
      return undefined;
    },
    applyEdits: () => {
      applied = true;
    },
  });
  key('F2')!.run!(view);
  await asked.promise;
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(applied).toBe(false);
});

const at = (line: number, character: number) => ({ line, character });

test('applyTextEdits applies edits given in any order', () => {
  expect(
    applyTextEdits('ab\ncd', [
      { newText: 'D', range: { start: at(1, 1), end: at(1, 2) } },
      { newText: 'A', range: { start: at(0, 0), end: at(0, 1) } },
    ]),
  ).toBe('Ab\ncD');
});

test('applyTextEdits counts CR and CRLF lines and keeps them', () => {
  expect(
    applyTextEdits('a\rbb\r\nc', [
      { newText: 'B', range: { start: at(1, 0), end: at(1, 2) } },
      { newText: 'C', range: { start: at(2, 0), end: at(2, 1) } },
    ]),
  ).toBe('a\rB\r\nC');
});

test('F2 stops when the source changes before the reply', async () => {
  const told = Promise.withResolvers<string[]>();
  let applied = false;
  const { view, key } = opened('on go\n  put 1 into tot¦al\nend go\n', {
    askName: async () => {
      view.dispatch({ changes: { from: 0, insert: '  ' } });
      return 'sum';
    },
    applyEdits: () => {
      applied = true;
    },
    references: lines => told.resolve(lines),
  });
  key('F2')!.run!(view);
  expect(await told.promise).toEqual([
    'Rename: the source changed; press F2 again',
  ]);
  expect(applied).toBe(false);
});

test('F12 says nothing when its client is disposed meanwhile', async () => {
  const told: string[][] = [];
  const { lsp, view, key } = opened('on go\n  put 1 into tot¦al\nend go\n', {
    references: lines => told.push(lines),
  });
  key('F12')!.run!(view);
  key('Shift-F12')!.run!(view);
  lsp.dispose();
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(told).toEqual([]);
});
