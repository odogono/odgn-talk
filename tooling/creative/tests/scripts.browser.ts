// Run on a dedicated page without main.js; see README.md.
import { forEachDiagnostic, type Diagnostic } from '@codemirror/lint';
import { EditorView } from '@codemirror/view';
import { createElement, createProject } from '../src/model';
import { mountStack } from '../src/stack';
import { Autosave } from '../src/autosave';
import { readProjectFile, writeProjectFile } from '../src/project-file';
import { openProjectStorage } from '../src/storage';

const assert = (value: unknown, message: string) => {
  if (!value) {
    throw new Error(message);
  }
};
const until = async (check: () => boolean) => {
  for (let i = 0; i < 100; i++) {
    if (check()) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error('Timed out waiting for Script diagnostics');
};
const windows = () => [
  ...document.querySelectorAll<HTMLElement>('.script-window'),
];
const viewOf = (win: HTMLElement) =>
  EditorView.findFromDOM(win.querySelector('.cm-editor')!)!;
const buttonIn = (win: HTMLElement, label: string) =>
  [...win.querySelectorAll<HTMLButtonElement>('button')].find(
    b => b.textContent === label,
  );
// Chooses a Code Browser column entry, waiting for it to render.
const choose = async (win: HTMLElement, label: string) => {
  await until(() => !!buttonIn(win, label));
  buttonIn(win, label)!.click();
};
const tick = () => new Promise(requestAnimationFrame);
const diagnosticsIn = (view: EditorView) => {
  const found: Diagnostic[] = [];
  forEachDiagnostic(view.state, d => found.push(d));
  return found;
};
const source =
  'on click {button: 0}\n  put the label of button1 into message\nend click\n';
const open = (name: string, shiftKey = false) => {
  document
    .querySelector(`#page [data-element="${name}"]`)!
    .dispatchEvent(new MouseEvent('dblclick', { bubbles: true, shiftKey }));
};
export const runBrowserTests = async () => {
  const results: { error?: string; name: string; passed: boolean }[] = [];
  const test = async (name: string, run: () => void | Promise<void>) => {
    try {
      await run();
      results.push({ name, passed: true });
    } catch (error) {
      results.push({ name, passed: false, error: String(error) });
    }
  };
  const project = createProject('Script browser check');
  project.pages[0]!.elements = [
    createElement('button', 'button1'),
    createElement('text', 'text1'),
  ];
  const shell = mountStack(project);
  const library = () => shell.editor.project.libraries[0]!.source;
  const storage = await openProjectStorage(indexedDB);
  const stored = await storage.saveProject(undefined, shell.editor.project);
  const autosave = new Autosave(async () => {
    await storage.saveProject(stored.id, shell.editor.project);
  });
  shell.editor.onChange = () => autosave.markDirty();
  await test('opening, Message Path, deduplication and authored edits', async () => {
    open('button1');
    const win = windows()[0]!;
    assert(windows().length === 1, 'Element Script opens');
    open('button1');
    assert(
      windows().length === 1 && win.classList.contains('front'),
      'Existing window comes forward',
    );
    const view = viewOf(win);
    view.dispatch({ changes: { from: 0, insert: source } });
    assert(
      shell.editor.project.pages[0]!.elements[0]!.script === source,
      'Script edits reach authored owner',
    );
    await until(
      () =>
        win.querySelector('.script-problems')!.textContent === '✓ No problems',
    );
    const path = win.querySelectorAll<HTMLButtonElement>(
      '.message-path button',
    );
    assert(path.length === 3, 'Element → Page → Project');
    for (const [index, owner] of [
      shell.editor.page,
      shell.editor.project,
    ].entries()) {
      shell.openScript(owner);
      assert(windows().length === 1, 'All sources share one Code Browser');
      view.dispatch({ changes: { from: 0, insert: `-- Script ${index}` } });
    }
    shell.openScript(shell.editor.element('button1')!);
    assert(
      shell.editor.project.script === '-- Script 1' &&
        shell.editor.project.pages[0]!.script === '-- Script 0',
      'All owner kinds are editable',
    );
  });
  await test('Script windows resize in both directions and the editor fills them', async () => {
    const win = windows()[0]!;
    assert(getComputedStyle(win).resize === 'both', 'Window has a resize grip');
    const view = viewOf(win);
    const before = view.dom.getBoundingClientRect();
    const original = { width: win.style.width, height: win.style.height };
    win.style.width = `${win.offsetWidth + 100}px`;
    win.style.height = `${win.offsetHeight + 100}px`;
    await new Promise(requestAnimationFrame);
    const after = view.dom.getBoundingClientRect();
    assert(after.width > before.width + 90, 'Editor grows with window width');
    assert(
      after.height > before.height + 90,
      'Editor grows with window height',
    );
    win.style.width = '340px';
    win.style.height = '280px';
    await new Promise(requestAnimationFrame);
    assert(
      view.dom.offsetWidth < before.width,
      'Editor shrinks with window width',
    );
    assert(
      view.dom.offsetHeight < before.height,
      'Editor shrinks with window height',
    );
    win.style.width = '3000px';
    win.style.height = '3000px';
    const bounds = win.getBoundingClientRect();
    assert(
      bounds.right <= innerWidth && bounds.bottom <= innerHeight,
      'Window stays within viewport',
    );
    win.style.width = original.width;
    win.style.height = original.height;
  });
  await test('renaming refreshes diagnostics and undo preserves window identity', async () => {
    const win = windows()[0]!;
    shell.editor.renameElement('button1', 'newButton');
    shell.redraw();
    await until(() =>
      win
        .querySelector('.script-problems')!
        .textContent!.includes('unknown name'),
    );
    assert(
      win
        .querySelector('.code-source-title')!
        .textContent!.includes('newButton'),
      'Window follows rename',
    );
    shell.editor.undo();
    shell.redraw();
    await until(
      () =>
        win.querySelector('.script-problems')!.textContent === '✓ No problems',
    );
    assert(
      win.querySelector('.code-source-title')!.textContent!.includes('button1'),
      'Window follows undo',
    );
    const view = viewOf(win);
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: '-- changed' },
    });
    shell.editor.undo();
    shell.redraw();
    assert(
      view.state.doc.toString() === source,
      'Global undo updates open editor',
    );
    shell.editor.redo();
    shell.redraw();
    assert(
      view.state.doc.toString() === '-- changed',
      'Global redo updates open editor',
    );
  });
  await test('Script edits autosave and survive portable export/import', async () => {
    await autosave.flush();
    const saved = await storage.loadProject(stored.id);
    assert(
      saved.project.pages[0]!.elements[0]!.script === '-- changed',
      'Autosaved Script',
    );
    const bytes = await writeProjectFile(shell.editor.project, new Map());
    const imported = await readProjectFile(bytes);
    assert(
      imported.project.pages[0]!.elements[0]!.script === '-- changed',
      'Element Script round trip',
    );
    assert(
      imported.project.pages[0]!.script === '-- Script 0' &&
        imported.project.script === '-- Script 1',
      'Page and Project round trip',
    );
  });
  await test('custom Handler edits refresh diagnostics without hiding name errors', async () => {
    shell.openScript(shell.editor.project);
    const win = windows()[0]!;
    const view = viewOf(win);
    const original = view.state.doc.toString();
    const script =
      'on foundChart\n  put missingName into chart\nend foundChart\n';
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: script },
    });
    await until(() =>
      win
        .querySelector('.script-problems')!
        .textContent!.includes('unknown name'),
    );
    assert(
      !win
        .querySelector('.script-problems')!
        .textContent!.includes('does not declare'),
      'Custom message is declared after editing',
    );
    view.dispatch({
      changes: {
        from: 0,
        to: view.state.doc.length,
        insert: script.replace('missingName', 'true'),
      },
    });
    await until(
      () =>
        win.querySelector('.script-problems')!.textContent === '✓ No problems',
    );
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: original },
    });
  });
  await test('live Info edits keep focus and undo as one step', async () => {
    shell.editor.click('button1');
    await until(() => !!document.querySelector('#info [data-field="label"]'));
    const label = document.querySelector<HTMLInputElement>(
      '#info [data-field="label"]',
    )!;
    const before = shell.editor.element('button1');
    label.focus();
    for (const value of ['G', 'Go']) {
      label.value = value;
      label.dispatchEvent(new Event('input', { bubbles: true }));
      assert(
        label.isConnected && document.activeElement === label,
        'Live input keeps its DOM and focus',
      );
      assert(
        shell.editor.element('button1')?.kind === 'button',
        'Owner remains a button',
      );
    }
    label.dispatchEvent(new Event('change', { bubbles: true }));
    shell.editor.undo();
    assert(
      shell.editor.element('button1') === before,
      'One undo restores the starting owner',
    );
  });
  await test('authored text keeps its editable DOM through live updates', () => {
    open('text1');
    const node = document.querySelector<HTMLElement>(
      '#page [data-element="text1"]',
    )!;
    node.focus();
    node.textContent = 'Edited text';
    node.dispatchEvent(new InputEvent('input', { bubbles: true }));
    assert(
      node.isConnected && document.activeElement === node,
      'Text editing retains its DOM and focus',
    );
    const element = shell.editor.element('text1');
    assert(
      element?.kind === 'text' &&
        element.richText[0]?.runs[0]?.text === 'Edited text',
      'Text reaches the frozen root',
    );
    node.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }),
    );
    assert(
      node.isConnected && node.textContent === 'Text',
      'Text undo retains the editable node',
    );
    node.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  await test('source selection preserves cursor and canvas selection', () => {
    const canvasPage = shell.editor.pageIndex;
    shell.openScript(shell.editor.project);
    const view = viewOf(windows()[0]!);
    view.dispatch({ selection: { anchor: 3 } });
    shell.openScript(shell.editor.page);
    shell.openScript(shell.editor.project);
    assert(
      view.state.selection.main.head === 3,
      'Cursor survives source switching',
    );
    assert(
      shell.editor.pageIndex === canvasPage,
      'Code selection leaves the canvas unchanged',
    );
  });
  await test('long source restores its scroll position when switching sources', async () => {
    shell.openScript(shell.editor.project);
    const view = viewOf(windows()[0]!);
    view.dispatch({
      changes: {
        from: 0,
        to: view.state.doc.length,
        insert: Array(200).fill('-- A source line').join('\n'),
      },
    });
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    view.scrollDOM.scrollTop = 400;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    const before = view.scrollDOM.scrollTop;
    shell.openScript(shell.editor.page);
    shell.openScript(shell.editor.project);
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    assert(
      Math.abs(view.scrollDOM.scrollTop - before) < 2,
      'Source scroll position survives switching',
    );
  });
  await test('Libraries create, edit, rename, diagnose imports and undo deletion', async () => {
    const win = windows()[0]!;
    await choose(win, 'Libraries');
    await choose(win, '+ New Library');
    const view = viewOf(win);
    view.dispatch({
      changes: { from: 0, insert: 'function answer\n return 42\nend answer' },
    });
    const id = shell.editor.project.libraries[0]!.id!;
    await until(() => !!buttonIn(win, 'library1'));
    buttonIn(win, 'library1')!.dispatchEvent(
      new MouseEvent('click', { bubbles: true, detail: 2 }),
    );
    await until(() => !!win.querySelector('[aria-label="Library name"]'));
    const nameInput = win.querySelector<HTMLInputElement>(
      '[aria-label="Library name"]',
    )!;
    nameInput.focus();
    nameInput.value = 'answers';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(requestAnimationFrame);
    nameInput.blur();
    await until(() => shell.editor.project.libraries[0]!.name === 'answers');
    await until(
      () =>
        win.querySelector('.script-problems')!.textContent === '✓ No problems',
    );
    shell.openScript(shell.editor.project);
    view.dispatch({
      changes: {
        from: 0,
        to: view.state.doc.length,
        insert:
          'use answer from answers\non startPlay\n put answer() into n\nend startPlay',
      },
    });
    await until(
      () =>
        win.querySelector('.script-problems')!.textContent === '✓ No problems',
    );
    shell.editor.edit(({ tree }) => tree.renameLibrary(id, 'renamedAnswers'));
    shell.redraw();
    await until(() =>
      win
        .querySelector('.script-problems')!
        .textContent!.includes('unknown import'),
    );
    shell.editor.undo();
    shell.redraw();
    await until(
      () =>
        win.querySelector('.script-problems')!.textContent === '✓ No problems',
    );
    shell.openLibrary(id);
    await until(() => !!buttonIn(win, 'answers'));
    buttonIn(win, 'answers')!.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        clientX: 10,
        clientY: 10,
      }),
    );
    buttonIn(document.body, 'Delete Library')!.click();
    assert(shell.editor.project.libraries.length === 0, 'Library deleted');
    shell.editor.undo();
    shell.redraw();
    assert(
      shell.editor.project.libraries[0]!.id === id,
      'Undo restores Library identity',
    );
    shell.openLibrary(id);
    assert(
      view.state.doc.toString().includes('return 42'),
      'Undo restores Library source',
    );
    shell.setReadOnly(true);
    await tick();
    assert(
      buttonIn(win, '+ New Library')!.disabled,
      'Library management is read-only',
    );
    shell.setReadOnly(false);
  });
  await test('F2 renames through the Script and its Library as one edit (#2405)', async () => {
    const win = windows()[0]!;
    const view = viewOf(win);
    const problems = () => win.querySelector('.script-problems')!.textContent;
    const press = () =>
      view.contentDOM.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'F2', bubbles: true }),
      );
    const original = window.prompt;
    const asked: (string | undefined)[] = [];
    window.prompt = (_message, placeholder) => {
      asked.push(placeholder);
      return 'reply';
    };
    try {
      shell.openScript(shell.editor.project);
      await until(() => problems() === '✓ No problems');
      const call = view.state.doc.toString().indexOf('answer()');
      // While browsing, a rename changes nothing.
      shell.setReadOnly(true);
      view.dispatch({ selection: { anchor: call + 2 } });
      press();
      await until(() => problems()!.startsWith('Rename:'));
      assert(
        library().includes('function answer'),
        'A rename while browsing changes nothing',
      );
      shell.setReadOnly(false);
      // From the Library, the Project Script's import would not follow.
      shell.openLibrary(shell.editor.project.libraries[0]!.id!);
      const declared = view.state.doc.toString().indexOf('answer');
      view.dispatch({ selection: { anchor: declared + 2 } });
      press();
      await until(() => problems()!.includes('also imports answer'));
      assert(
        library().includes('function answer'),
        'A rename other Scripts import changes nothing',
      );
      shell.openScript(shell.editor.project);
      view.dispatch({ selection: { anchor: call + 2 } });
      press();
      await until(() => shell.editor.project.script.includes('reply()'));
      assert(asked.at(-1) === 'answer', 'F2 asks from the old name');
      assert(
        view.state.doc.toString().includes('use reply from answers'),
        'The shown Script follows the rename',
      );
      assert(
        library().includes('function reply'),
        'The rename reaches the Library',
      );
      shell.editor.undo();
      shell.redraw();
      assert(
        shell.editor.project.script.includes('answer()') &&
          library().includes('function answer'),
        'One undo takes back the whole rename',
      );
      await until(() => problems() === '✓ No problems');
    } finally {
      window.prompt = original;
      shell.setReadOnly(false);
    }
  });
  await test('Test Scripts create, check, run and link a failure to its line', async () => {
    const win = windows()[0]!;
    const button = (label: string) =>
      [...win.querySelectorAll<HTMLButtonElement>('button')].find(
        b => b.textContent === label,
      )!;
    await choose(win, 'Tests');
    await choose(win, '+ New Test Script');
    const script = shell.editor.project.testScripts[0]!;
    assert(script.name === 'tests1.test', 'A new Test Script is named');
    const view = viewOf(win);
    view.dispatch({
      changes: {
        from: 0,
        to: view.state.doc.length,
        insert: [
          'use assertEqual from test',
          'on testLabel',
          '  ask harness to click "button1" and wait',
          '  ask harness for property "label", "button1"',
          '  assertEqual(it, "nope")',
          'end testLabel',
          '',
        ].join('\n'),
      },
    });
    await until(
      () =>
        win.querySelector('.script-problems')!.textContent === '✓ No problems',
    );
    button('Run Tests').click();
    await until(
      () =>
        win.querySelector('.test-results [role="status"]')?.textContent ===
        '0 passed, 1 failed',
    );
    shell.openScript(shell.editor.project);
    win
      .querySelector<HTMLButtonElement>('.test-results li.failed button')!
      .click();
    assert(
      view.state.doc.lineAt(view.state.selection.main.head).number === 5,
      'A failure opens its line',
    );
    shell.editor.edit(({ tree }) => tree.removeTestScript(script.id!));
    shell.redraw();
  });
  await test('the columns choose Sources and Scripts and jump to Handlers', async () => {
    const win = windows()[0]!;
    const view = viewOf(win);
    await choose(win, 'Page: page1');
    await choose(win, 'text1');
    assert(
      win.querySelector('.code-source-title')!.textContent ===
        'Script of Element “text1”',
      'Choosing an Element shows its Script',
    );
    view.dispatch({
      changes: {
        from: 0,
        to: view.state.doc.length,
        insert:
          'on click {button: 0}\n  beep\nend click\n\non keyDown k\n  beep\nend keyDown\n',
      },
    });
    shell.redraw();
    await choose(win, 'on keyDown');
    assert(
      view.state.doc.lineAt(view.state.selection.main.head).number === 5,
      'A Handler opens at its line',
    );
    await choose(win, 'Project: ' + shell.editor.project.name);
    assert(
      buttonIn(win, 'Project Script')?.getAttribute('aria-current') === 'true',
      'The Project shows its Script',
    );
  });
  await test("the Dictionary window lists the selected Script's Grants", async () => {
    shell.openScript(shell.editor.project);
    const win = windows()[0]!;
    buttonIn(win, 'Dictionary')!.click();
    const dictionary = document.getElementById('dictionary-window')!;
    await until(() => !!dictionary.querySelector('.dictionary-op'));
    const grants = () =>
      [
        ...dictionary.querySelectorAll('section[aria-label="Grants"] button'),
      ].map(b => b.textContent);
    assert(
      grants().includes('folio') && !grants().includes('harness'),
      'A Script holds the Folio Grants',
    );
    await choose(dictionary, 'folio');
    await choose(dictionary, 'show');
    const entry = dictionary.querySelector('.dictionary-op')!;
    assert(
      entry.getAttribute('aria-label') === 'show' &&
        entry.querySelector('p') &&
        entry.querySelectorAll('li').length > 0 &&
        entry.querySelector('pre code')?.textContent === 'show welcomeText',
      'An Operation shows its description, facts and examples',
    );
    shell.editor.edit(({ tree }) => tree.addTestScript('t.test', ''));
    shell.redraw();
    shell.openTestScript(shell.editor.project.testScripts[0]!.id!, 1);
    await until(() => grants().join() === 'harness');
    shell.editor.edit(({ tree }) =>
      tree.removeTestScript(shell.editor.project.testScripts[0]!.id!),
    );
    shell.redraw();
  });
  await test('right-clicking a call shows it in the Dictionary', async () => {
    shell.openScript(shell.editor.project);
    const win = windows()[0]!;
    const view = viewOf(win);
    view.dispatch({
      changes: {
        from: 0,
        to: view.state.doc.length,
        insert: 'on startPlay\n  hide button1\nend startPlay\n',
      },
    });
    await tick();
    const pos = view.state.doc.toString().indexOf('hide') + 1;
    const at = view.coordsAtPos(pos)!;
    const event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: at.left + 1,
      clientY: (at.top + at.bottom) / 2,
    });
    view.contentDOM.dispatchEvent(event);
    assert(event.defaultPrevented, 'A call replaces the browser menu');
    buttonIn(document.body, 'Show folio hide in Dictionary')!.click();
    const dictionary = document.getElementById('dictionary-window')!;
    await until(
      () =>
        dictionary
          .querySelector('.dictionary-op')
          ?.getAttribute('aria-label') === 'hide',
    );
    assert(!dictionary.hidden, 'The Dictionary opens');
    const away = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: at.left + 1,
      clientY: view.coordsAtPos(0)!.top + 2,
    });
    view.contentDOM.dispatchEvent(away);
    assert(!away.defaultPrevented, 'Elsewhere keeps the browser menu');
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: '' },
    });
  });
  await test('a missing Music sound offers an editor quick fix (#1963)', async () => {
    shell.openScript(shell.editor.project);
    const win = windows()[0]!;
    const view = viewOf(win);
    const original = view.state.doc.toString();
    view.dispatch({
      changes: {
        from: 0,
        to: view.state.doc.length,
        insert: 'on go\n  play "bd zz"\nend go\n',
      },
    });
    const fixes = () => diagnosticsIn(view).flatMap(d => d.actions ?? []);
    await until(() => fixes().length === 1);
    assert(fixes()[0]!.name === 'Add “bd” from Music', 'Fix names bd');
    assert(
      diagnosticsIn(view).some(d => d.message.includes('“zz”')),
      'A sound Music lacks is still reported',
    );
    const before = shell.editor.project.assets.length;
    fixes()[0]!.apply(view, 0, 0);
    await until(() => shell.editor.project.assets.some(a => a.name === 'bd'));
    await until(() => fixes().length === 0);
    assert(
      shell.editor.project.assets.length === before + 1,
      'The fix adds one sound',
    );
    shell.editor.undo();
    shell.redraw();
    await until(() => fixes().length === 1);
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: original },
    });
  });
  await test('text gestures, close, read-only and Project replacement', () => {
    open('text1', true);
    assert(windows().length === 1, 'Shift-double-click selects text Script');
    windows().at(-1)!.querySelector<HTMLButtonElement>('.close')!.click();
    assert(
      windows().length === 1 && windows()[0]!.hidden,
      'Close hides the browser',
    );
    document.querySelector('#page [data-element="text1"]')!.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        metaKey: true,
        altKey: true,
      }),
    );
    assert(
      windows().length === 1 && !windows()[0]!.hidden,
      'Command-option-click reopens the browser',
    );
    shell.setReadOnly(true);
    assert(
      windows().every(win => viewOf(win).state.readOnly),
      'All editors become read-only',
    );
    shell.editor.replaceProject(createProject('Next'));
    shell.redraw();
    assert(windows().length === 0, 'Switching Project closes stale editors');
  });
  await storage.deleteProject(stored.id);
  storage.close();
  return results;
};
