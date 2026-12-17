import { expect, test } from 'bun:test';
import {
  createLanguageServer,
  type LspDiagnostic,
  type RpcMessage,
} from '../../stack/src/lsp';
import { readManifest } from '../../stack/src/lsp/manifest';
import { serializeProject } from '../src/project-file';
import { StackEditor } from '../src/editing';
import {
  createElement,
  createPage,
  createProject,
  ELEMENT_KINDS,
} from '../src/model';
import { FOLIO_GRANTS } from '../src/grants';
import { languageConfiguration, scriptManifest } from '../src/script-manifest';
import { createLighthouseProject } from '../src/examples/lighthouse';
import { createTetrisProject } from '../src/examples/tetris';

const fixture = () => {
  const project = createProject('Story');
  const page = project.pages[0]!;
  page.elements = ELEMENT_KINDS.map(kind => createElement(kind, `${kind}1`));
  const other = createPage('otherPage');
  other.elements.push(createElement('button', 'otherButton'));
  project.pages.push(other);
  return { project, page, other };
};

test('each owner gets its scoped names, typed properties and six Grants', () => {
  const { project, page } = fixture();
  for (const owner of [project, page, ...page.elements]) {
    const manifest = readManifest(scriptManifest(project, owner));
    expect(manifest.objects).toEqual(
      owner === project
        ? project.pages.map(p => p.name)
        : [
            ...project.pages.map(p => p.name),
            ...page.elements.map(e => e.name),
            'thisPage',
            'project',
          ],
    );
    // tests/grants.test.ts checks each Grant's Operations.
    expect([...manifest.grants.keys()]).toEqual(
      FOLIO_GRANTS.map(grant => grant.name),
    );
    const folio = manifest.grants.get('folio')!;
    expect([...folio.values()].map(op => [op.name, op.command])).toEqual([
      ['hide', true],
      ['show', true],
    ]);
    expect(manifest.objects).not.toContain('otherButton');
    expect(
      manifest.objectKinds.get('button')!.props.get('label')!.shape,
    ).toEqual({ k: 'kind', kind: 'text' });
    expect(manifest.objectKinds.get('page')!.props.get('name')!.readOnly).toBe(
      true,
    );
    expect(manifest.objectKinds.get('text')!.props.has('editable')).toBe(true);
    expect(manifest.objectKinds.get('project')!.props.has('designWidth')).toBe(
      false,
    );
    for (const kind of ['rectangle', 'ellipse']) {
      expect(
        manifest.objectKinds.get(kind)!.props.get('thickness'),
      ).toMatchObject({
        shape: { k: 'kind', kind: 'number' },
        readOnly: false,
      });
    }
  }
});

test('user calls check cleanly against the manifest', () => {
  const { project, page } = fixture();
  const source = `on click
  ask user to confirm "Again?" and wait
  ask user to choose ["a", "b"], {prompt: "Pick", multiple: true} and wait
  ask user to enter "Name", {default: "Ada"} and wait
  tell user to notify "Saved", {title: "Folio"}
end click`;
  const { diagnostics } = language(scriptManifest(project, page), source);
  expect(diagnostics().filter(d => d.severity === 1)).toEqual([]);
});

const language = (manifest: unknown, text: string) => {
  const sent: RpcMessage[] = [];
  const server = createLanguageServer(message => sent.push(message));
  server.configure(languageConfiguration(manifest as never));
  server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { capabilities: {} },
  });
  const uri = 'creative:///test.talk';
  server.handle({
    jsonrpc: '2.0',
    method: 'textDocument/didOpen',
    params: {
      textDocument: { uri, languageId: 'northtalk', version: 1, text },
    },
  });
  const diagnostics = () =>
    (
      sent.filter(m => m.method === 'textDocument/publishDiagnostics').at(-1)!
        .params as { diagnostics: LspDiagnostic[] }
    ).diagnostics;
  return { server, diagnostics, sent, uri };
};

test('sample Project custom messages have no unknown-message hints', async () => {
  const { project } = await createLighthouseProject();
  for (const owner of [
    project,
    ...project.pages.flatMap(p => [p, ...p.elements]),
  ]) {
    const { diagnostics } = language(
      scriptManifest(project, owner),
      owner.script ?? '',
    );
    expect(diagnostics().filter(d => d.code === 'unknown-message')).toEqual([]);
  }
});

test('element references against a Page check cleanly in the language server', async () => {
  const { project } = await createTetrisProject();
  const page = project.pages[0]!;
  expect(page.script).toContain('element ("cell_" & r & "_" & c) of thisPage');
  const { diagnostics } = language(scriptManifest(project, page), page.script!);
  expect(diagnostics().filter(d => d.severity === 1)).toEqual([]);
});

test('custom messages retain selectors and arity without declaring strings or fallback handlers', () => {
  const { project, page } = fixture();
  for (const owner of [project, page, page.elements[0]!]) {
    owner.script = `on found clue
end found
on move piece to square
end move
on found clue where clue is nothing
end found
on any message m
end any message
on keyDown key
end keyDown
on keyUp key
end keyUp
constant example = "on fake"
`;
    const data = scriptManifest(project, owner);
    const manifest = readManifest(data);
    expect(data.messages.filter(m => m.name === 'found')).toEqual([
      { name: 'found', args: ['value'] },
    ]);
    expect(data.messages.find(m => m.name === 'move:to:')!.args).toEqual([
      'value',
      'value',
    ]);
    expect(data.messages.find(m => m.name === 'keyDown')!.args).toEqual([
      'text',
    ]);
    expect(data.messages.find(m => m.name === 'keyUp')!.args).toEqual(['text']);
    expect(manifest.messages).not.toContain('fake');
    expect(manifest.messages).not.toContain('any');
    expect(
      language(data, owner.script)
        .diagnostics()
        .filter(d => d.code === 'unknown-message'),
    ).toEqual([]);
  }
});

test('Host Commands hide and show are completed, documented and checked, unless the Script answers them', () => {
  const { project, page } = fixture();
  const owner = page.elements.find(e => e.kind === 'button')!;
  const request = (
    server: ReturnType<typeof language>['server'],
    sent: RpcMessage[],
    uri: string,
    method: string,
    line: number,
    character: number,
  ) => {
    server.handle({
      jsonrpc: '2.0',
      id: 2,
      method,
      params: { textDocument: { uri }, position: { line, character } },
    });
    return sent.at(-1)!.result as never;
  };
  const source = 'on click\n  hi\n  hide\n  show text1\nend click\n';
  const { server, sent, uri, diagnostics } = language(
    scriptManifest(project, owner),
    source,
  );
  const items: { documentation?: unknown; label: string }[] = request(
    server,
    sent,
    uri,
    'textDocument/completion',
    1,
    4,
  );
  expect(JSON.stringify(items.find(i => i.label === 'hide'))).toContain(
    'Hides an Element',
  );
  const hover: { contents: { value: string } } = request(
    server,
    sent,
    uri,
    'textDocument/hover',
    2,
    3,
  );
  expect(hover.contents.value).toContain('Hides an Element');
  // Checked at load as the Operation call it is, at the command's name.
  expect(
    diagnostics()
      .filter(d => d.code === 'wrong argument count')
      .map(d => d.range.start.line),
  ).toEqual([2]);
  expect(
    diagnostics().filter(d =>
      ['message-argument-count', 'unknown-message'].includes(String(d.code)),
    ),
  ).toEqual([]);

  // A Script's own `on hide` takes its calls; the shadowing is Linted.
  owner.script = 'on hide\nend hide\non click\n  hide\nend click\n';
  const own = language(scriptManifest(project, owner), owner.script);
  const ownHover: { contents: { value: string } } = request(
    own.server,
    own.sent,
    own.uri,
    'textDocument/hover',
    3,
    3,
  );
  expect(ownHover.contents.value).not.toContain('Hides an Element');
  expect(own.diagnostics().filter(d => d.severity === 1)).toEqual([]);
  expect(
    own.diagnostics().filter(d => d.code === 'shadowed-host-command'),
  ).toHaveLength(1);
});

const hoverAt = (source: string, line: number, character: number): string => {
  const { project, page } = fixture();
  const owner = page.elements.find(e => e.kind === 'button')!;
  const { server, sent, uri, diagnostics } = language(
    scriptManifest(project, owner),
    source,
  );
  expect(diagnostics().filter(d => d.severity === 1)).toEqual([]);
  server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'textDocument/hover',
    params: { textDocument: { uri }, position: { line, character } },
  });
  return (sent.at(-1)!.result as { contents: { value: string } }).contents
    .value;
};

test("hover on a Handler head counts Folio's declared costs (#1606, #1610)", () => {
  // Success pays for two Nothing results. If show fails, its 128 Fuel
  // conversion and 4 Fuel unwind replace its 1 conversion and 3 for return.
  expect(
    hoverAt('on click\n  hide text1\n  show text1\nend click\n', 0, 3),
  ).toContain(
    'Fuel estimate: 27, plus 4 per Handler Clause tried\n' +
      '+ more with larger values: capability (line 2, line 3)\n' +
      'Fuel Bound: 161\n' +
      'Successful completion ≤ 33\n' +
      'Exceptional exit ≤ 161\n' +
      'with text ≤ 256 Characters',
  );
});

test("a Fuel Bound over one frame's Pump Fuel says how many frames (#1610)", () => {
  expect(
    hoverAt(
      'on click\n  repeat 400 times\n    hide text1\n  end repeat\nend click\n',
      0,
      3,
    ),
  ).toMatch(
    /Fuel Bound: [\d,]+, more than one frame's 5,000 \(it may spread over \d+ frames\)/,
  );
});

test('LSP diagnoses misspelt names and refreshes after renames on each Page', () => {
  const { project, page, other } = fixture();
  const source =
    'on click\n  put the label of button1 into message\nend click\n';
  const local = language(scriptManifest(project, page), source);
  const remote = language(scriptManifest(project, other), source);
  expect(local.diagnostics().filter(d => d.severity === 1)).toEqual([]);
  expect(remote.diagnostics().some(d => d.code === 'unknown name')).toBe(true);
  const editor = new StackEditor(project);
  editor.renameElement('button1', 'renamedButton');
  local.server.configure({
    manifest: scriptManifest(editor.project, editor.page),
  });
  expect(local.diagnostics().some(d => d.code === 'unknown name')).toBe(true);
  editor.undo();
  local.server.configure({
    manifest: scriptManifest(editor.project, editor.page),
  });
  expect(local.diagnostics().filter(d => d.severity === 1)).toEqual([]);
});

test('LSP offers kind-specific properties for bound names', () => {
  const { project, page } = fixture();
  const { server, sent, uri } = language(
    scriptManifest(project, page),
    'on click\n  put the label of button1 into x\nend click\n',
  );
  server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'textDocument/completion',
    params: {
      textDocument: { uri },
      position: { line: 1, character: 12 },
    },
  });
  const items = sent.at(-1)!.result as { label: string }[];
  expect(items.some(item => item.label === 'label')).toBe(true);
});

test('session ids follow Script owners through rename, reorder and history without entering files', () => {
  const { project } = fixture();
  const editor = new StackEditor(project);
  const button = editor.page.elements.find(e => e.kind === 'button')!;
  const id = button.id;
  editor.renameElement(button.name, 'newButton');
  editor.movePage(0, 1);
  expect(
    editor.project.pages[1]!.elements.find(e => e.name === 'newButton')!.id,
  ).toBe(id);
  editor.undo();
  editor.undo();
  expect(editor.element('button1')!.id).toBe(id);
  editor.redo();
  expect(editor.element('newButton')!.id).toBe(id);
  expect(JSON.stringify(serializeProject(editor.project))).not.toContain(
    '"id"',
  );
});

test('the declared Grants accept the settled call forms', () => {
  const { project, page } = fixture();
  const calls = [
    'tell pages to show thisPage',
    'ask elements to create "button", thisPage',
    'ask elements to create "button", thisPage, "newButton"',
    'ask elements to clone button1',
    'tell elements to delete button1',
    'ask elements to find "button1", thisPage',
    'tell sound to play "waves"',
    'tell sound to play "rain" with {repeat: true}',
    'tell sound to stop "rain"',
    'tell sound to stop',
  ];
  for (const call of calls) {
    const { diagnostics } = language(
      scriptManifest(project, page),
      `on click\n  ${call}\nend click\n`,
    );
    expect(diagnostics().filter(d => d.severity === 1)).toEqual([]);
  }
});
