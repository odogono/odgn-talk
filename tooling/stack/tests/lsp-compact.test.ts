import { describe, expect, test } from 'bun:test';
import { coreVersions } from '@northtalk/ts';
import {
  createLanguageServer,
  type LspDiagnostic,
  type RpcMessage,
} from '../src/lsp';

const applyEdits = (
  text: string,
  edits: {
    newText: string;
    range: {
      end: { character: number; line: number };
      start: { character: number; line: number };
    };
  }[],
): string => {
  const starts = [0];
  for (const m of text.matchAll(/\r\n|\r|\n/gu)) {
    starts.push(m.index + m[0].length);
  }
  const off = (p: { character: number; line: number }) =>
    starts[p.line]! + p.character;
  return [...edits]
    .sort((a, b) => off(b.range.start) - off(a.range.start))
    .reduce(
      (out, e) =>
        out.slice(0, off(e.range.start)) +
        e.newText +
        out.slice(off(e.range.end)),
      text,
    );
};

const sampleManifest = {
  kind: 'northtalk-host-manifest',
  version: '1',
  language: coreVersions.language,
  grants: [
    {
      name: 'console',
      capability: 'console',
      operations: [
        {
          name: 'write',
          description: 'Writes a value to the console.',
          mode: 'fire-and-forget',
          args: ['any'],
          errors: [],
        },
      ],
    },
    {
      name: 'clock',
      capability: 'clock',
      operations: [
        {
          name: 'now',
          description: 'Returns the current instant.',
          mode: 'immediate',
          ask: 'for',
          args: [],
          result: 'instant',
          errors: [],
        },
      ],
    },
  ],
  libraries: [],
  objectKinds: [
    {
      name: 'button',
      props: [
        { name: 'label', shape: 'text', readOnly: false },
        { name: 'enabled', shape: 'boolean', readOnly: true },
      ],
    },
  ],
  objects: [{ name: 'submitBtn', kind: 'button' }],
  ownerKind: 'button',
  messages: [
    {
      name: 'click',
      description: 'Delivered when the button is pressed.',
      args: [],
      receivers: ['button'],
    },
  ],
};

const createClient = () => {
  const notifications: RpcMessage[] = [];
  const responses = new Map<number, RpcMessage>();
  let nextId = 1;
  const server = createLanguageServer(msg => {
    if (msg.id !== undefined && msg.id !== null) {
      responses.set(Number(msg.id), msg);
    } else {
      notifications.push(msg);
    }
  });
  const request = <T = unknown>(method: string, params?: unknown): T => {
    const id = nextId++;
    server.handle({ jsonrpc: '2.0', id, method, params });
    const reply = responses.get(id);
    if (!reply) {
      throw new Error(`No reply for ${method}`);
    }
    if (reply.error) {
      throw new Error(`${reply.error.code}: ${reply.error.message}`);
    }
    return reply.result as T;
  };
  const notify = (method: string, params?: unknown) => {
    server.handle({ jsonrpc: '2.0', method, params });
  };
  const diagnosticsFor = (uri: string): LspDiagnostic[] => {
    const matching = notifications.filter(
      n =>
        n.method === 'textDocument/publishDiagnostics' &&
        (n.params as { uri: string }).uri === uri,
    );
    return (
      (matching.at(-1)?.params as { diagnostics: LspDiagnostic[] } | undefined)
        ?.diagnostics ?? []
    );
  };
  request('initialize', {
    capabilities: { textDocument: { hover: { contentFormat: ['markdown'] } } },
  });
  notify('initialized', {});
  return { server, request, notify, diagnosticsFor };
};

describe('LSP support for NorthTalk Compact (.nt)', () => {
  test('provides diagnostics, completion, hover, definition, references, rename, and formatting', () => {
    const { server, request, notify, diagnosticsFor } = createClient();
    server.configure({ manifest: sampleManifest });

    const uri = 'file:///workspace/app.nt';
    const text = `/// Computes a greeting.
fn greet(who) {
  return \`Hello \${who}\`
}

on click() {
  label = submitBtn.label
  msg = greet(label)
  say(msg)
}
`;
    notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'northtalk-compact', version: 1, text },
    });
    expect(diagnosticsFor(uri)).toEqual([]);

    // Member completion on Host Object `submitBtn.` and `me.` and Grant `clock.`.
    const objComplete = request<{ items: { label: string }[] }>(
      'textDocument/completion',
      { textDocument: { uri }, position: { line: 6, character: 20 } },
    );
    expect(objComplete.items.map(i => i.label)).toContain('label');
    expect(objComplete.items.map(i => i.label)).toContain('enabled');

    // Hover on `greet` call shows signature and `///` doc comment.
    const greetHover = request<{ contents: { value: string } } | null>(
      'textDocument/hover',
      { textDocument: { uri }, position: { line: 7, character: 10 } },
    );
    expect(greetHover?.contents.value).toContain('fn greet(who)');
    expect(greetHover?.contents.value).toContain('Computes a greeting.');

    // Hover on `submitBtn.label` shows Host Object property info.
    const propHover = request<{ contents: { value: string } } | null>(
      'textDocument/hover',
      { textDocument: { uri }, position: { line: 6, character: 22 } },
    );
    expect(propHover?.contents.value).toContain('label');
    expect(propHover?.contents.value).toContain('text');

    // Hover on `on click()` includes manifest message documentation.
    const msgHover = request<{ contents: { value: string } } | null>(
      'textDocument/hover',
      { textDocument: { uri }, position: { line: 5, character: 4 } },
    );
    expect(msgHover?.contents.value).toContain('on click()');
    expect(msgHover?.contents.value).toContain(
      'Delivered when the button is pressed',
    );

    // Go to definition on `greet` call jumps to `fn greet`.
    const def = request<{
      range: {
        end: { character: number; line: number };
        start: { character: number; line: number };
      };
      uri: string;
    } | null>('textDocument/definition', {
      textDocument: { uri },
      position: { line: 7, character: 10 },
    });
    expect(def).toEqual({
      uri,
      range: {
        start: { line: 1, character: 3 },
        end: { line: 1, character: 8 },
      },
    });

    // References finds both declaration and call site.
    const refs = request<{ range: { start: { line: number } } }[]>(
      'textDocument/references',
      {
        textDocument: { uri },
        position: { line: 1, character: 4 },
        context: { includeDeclaration: true },
      },
    );
    expect(refs.map(r => r.range.start.line)).toEqual([1, 7]);

    // Rename renames both declaration and call site.
    const renameEdit = request<{
      changes: Record<string, { newText: string }[]>;
    }>('textDocument/rename', {
      textDocument: { uri },
      position: { line: 7, character: 10 },
      newName: 'formatGreeting',
    });
    expect(renameEdit.changes[uri]?.length).toBe(2);

    // Formatting returns edits for unformatted Compact code.
    notify('textDocument/didChange', {
      textDocument: { uri, version: 2 },
      contentChanges: [{ text: "on   start(args){\n  x='hi'\n  say(x)\n}\n" }],
    });
    const edits = request<{ newText: string }[]>('textDocument/formatting', {
      textDocument: { uri },
    });
    expect(edits).toHaveLength(1);
    expect(edits[0]!.newText).toBe(
      'on start(args) {\n  x = "hi"\n  say(x)\n}\n',
    );
  });

  test('handles malformed drafts gracefully for diagnostics, completion, and hover', () => {
    const { server, request, notify, diagnosticsFor } = createClient();
    server.configure({ manifest: sampleManifest });

    const uri = 'file:///workspace/draft.nt';
    const draft = `/// Helper docs.
fn helper(x) {
  return x + 1
}

on click() {
  clock.
`;
    notify('textDocument/didOpen', {
      textDocument: {
        uri,
        languageId: 'northtalk-compact',
        version: 1,
        text: draft,
      },
    });

    const diags = diagnosticsFor(uri);
    expect(diags.length).toBeGreaterThan(0);

    // Grant member completion still works in a malformed draft!
    const grantComplete = request<{ items: { label: string }[] }>(
      'textDocument/completion',
      { textDocument: { uri }, position: { line: 6, character: 8 } },
    );
    expect(grantComplete.items.map(i => i.label)).toContain('now');

    // Hover on `helper` still works in a malformed draft!
    const hover = request<{ contents: { value: string } } | null>(
      'textDocument/hover',
      { textDocument: { uri }, position: { line: 1, character: 4 } },
    );
    expect(hover?.contents.value).toContain('fn helper(x)');
    expect(hover?.contents.value).toContain('Helper docs.');
  });

  test('reports conflicting public names with quick-fix code action and refuses reserved rename', () => {
    const { request, notify, diagnosticsFor } = createClient();
    const uri = 'file:///workspace/conflict.nt';
    const src = `fn add(a, b) {
  return a + b
}
`;
    notify('textDocument/didOpen', {
      textDocument: {
        uri,
        languageId: 'northtalk-compact',
        version: 1,
        text: src,
      },
    });
    const diags = diagnosticsFor(uri);
    expect(diags).toHaveLength(1);
    expect(diags[0]!.code).toBe('reserved public name');
    expect(diags[0]!.range.start).toEqual({ line: 0, character: 3 });

    const actions = request<
      {
        edit: { changes: Record<string, { newText: string }[]> };
        title: string;
      }[]
    >('textDocument/codeAction', {
      textDocument: { uri },
      range: diags[0]!.range,
    });
    expect(actions).toHaveLength(1);
    expect(actions[0]!.title).toContain('addValue');
    expect(actions[0]!.edit.changes[uri]![0]!.newText).toBe('addValue');

    // Renaming a public function to a reserved word is refused.
    expect(() =>
      request('textDocument/rename', {
        textDocument: { uri },
        position: { line: 0, character: 4 },
        newName: 'put',
      }),
    ).toThrow(/reserved word/);
  });

  test('supports mixed .nt and .talk Libraries in the same workspace', () => {
    const { server, request, notify, diagnosticsFor } = createClient();
    const compactLibUri = 'file:///workspace/compactHelper.nt';
    const talkLibUri = 'file:///workspace/talkHelper.talk';
    const talkScriptUri = 'file:///workspace/caller.talk';
    const compactScriptUri = 'file:///workspace/script.nt';

    const compactLib = `/// Doubles a number.
fn doubleValue(n) {
  return n * 2
}
`;
    const talkLib = `function tripleValue n
  return n * 3
end tripleValue
`;
    const talkCaller = `use doubleValue from compactHelper

on go
  say doubleValue(21)
end go
`;
    const compactScript = `on start(args) {
  say(tripleValue(7))
}
`;
    server.configure({
      manifest: sampleManifest,
      sources: [
        { uri: compactLibUri, text: compactLib, library: 'compactHelper' },
        { uri: talkLibUri, text: talkLib, library: 'talkHelper' },
      ],
    });
    notify('textDocument/didOpen', {
      textDocument: { uri: talkScriptUri, version: 1, text: talkCaller },
    });
    notify('textDocument/didOpen', {
      textDocument: { uri: compactScriptUri, version: 1, text: compactScript },
    });

    // `.talk` caller importing from `.nt` Library checks cleanly!
    expect(diagnosticsFor(talkScriptUri).filter(d => d.severity === 1)).toEqual(
      [],
    );

    // Go to definition from `.talk` caller lands on authored `.nt` declaration span!
    const defFromTalk = request<{
      range: { start: { character: number; line: number } };
      uri: string;
    } | null>('textDocument/definition', {
      textDocument: { uri: talkScriptUri },
      position: { line: 3, character: 8 },
    });
    expect(defFromTalk?.uri).toBe(compactLibUri);
    expect(defFromTalk?.range.start).toEqual({ line: 1, character: 3 });

    // Go to definition from `.nt` Script into `.talk` Library finds `tripleValue`!
    const defFromCompact = request<{
      range: { start: { character: number; line: number } };
      uri: string;
    } | null>('textDocument/definition', {
      textDocument: { uri: compactScriptUri },
      position: { line: 1, character: 8 },
    });
    expect(defFromCompact?.uri).toBe(talkLibUri);
    expect(defFromCompact?.range.start.line).toBe(0);
  });

  test('converts non-BMP Unicode scalar columns and CRLF accurately to LSP UTF-16 positions', () => {
    const { server, notify, diagnosticsFor } = createClient();
    server.configure({ manifest: sampleManifest });

    const uri = 'file:///workspace/unicode.nt';
    // Line 1 (0-indexed): `\tmsg = "😀😀"` then `;` (unsupported syntax).
    // UTF-16 offsets on line 1:
    //   0: '\t' (1), 1..7: 'msg = ' (6), 7: '"' (1), 8..9: '😀' (2), 10..11: '😀' (2), 12: '"' (1), 13: ';' (1)
    // Scalar column of `;` is 12 (1-based), while UTF-16 character is 13 (0-based)!
    const src = 'on start(args) {\r\n\tmsg = "😀😀";\r\n}\r\n';
    notify('textDocument/didOpen', {
      textDocument: { uri, version: 1, text: src },
    });
    const diags = diagnosticsFor(uri);
    expect(diags).toHaveLength(1);
    expect(diags[0]!.code).toBe('unsupported syntax');
    expect(diags[0]!.range.start).toEqual({ line: 1, character: 13 });
    expect(diags[0]!.range.end).toEqual({ line: 1, character: 14 });

    // Also test a Core semantic diagnostic mapped through CompactSourceMap after non-BMP text!
    // `const bad = 1 / 0` raises a Core load diagnostic at `/` after emoji comment/string.
    const loadUri = 'file:///workspace/unicode-load.nt';
    const loadSrc =
      'on start(args) {\r\n\t// 😀😀\r\n\tx = "😀" & unknownName\r\n}\r\n';
    notify('textDocument/didOpen', {
      textDocument: { uri: loadUri, version: 1, text: loadSrc },
    });
    const loadDiags = diagnosticsFor(loadUri);
    // `unknownName` starts at UTF-16 index 12 on line 2: `\tx = "😀" & ` = 1+4+1+2+1+3 = 12!
    const unk = loadDiags.find(d => d.message.includes('unknownName'));
    expect(unk).toBeDefined();
    expect(unk!.range.start).toEqual({ line: 2, character: 12 });
  });

  test('rename preserves shorthand keys, rejects collisions/keywords/malformed drafts, and updates callers in quick fix', () => {
    const { request, notify, diagnosticsFor } = createClient();

    // 1. Shorthand map key expands `{price}` -> `{price: fee}`.
    const shorthandUri = 'file:///workspace/short.nt';
    const shorthandSrc = `on go() {
  price = 10
  tax = 2
  m = {price}
  return m.price + price + tax
}
`;
    notify('textDocument/didOpen', {
      textDocument: { uri: shorthandUri, version: 1, text: shorthandSrc },
    });
    const shortRename = request<{
      changes: Record<
        string,
        {
          newText: string;
          range: {
            end: { character: number; line: number };
            start: { character: number; line: number };
          };
        }[]
      >;
    }>('textDocument/rename', {
      textDocument: { uri: shorthandUri },
      position: { line: 1, character: 3 },
      newName: 'fee',
    });
    const updatedShort = applyEdits(
      shorthandSrc,
      shortRename.changes[shorthandUri]!,
    );
    expect(updatedShort).toContain('fee = 10');
    expect(updatedShort).toContain('m = {price: fee}');
    expect(updatedShort).toContain('return m.price + fee + tax');

    // 2. Collision with existing binding `tax` is rejected.
    expect(() =>
      request('textDocument/rename', {
        textDocument: { uri: shorthandUri },
        position: { line: 1, character: 3 },
        newName: 'tax',
      }),
    ).toThrow(/already bound/);

    // 3. Compact keyword (`return`) is rejected even for a local variable.
    expect(() =>
      request('textDocument/rename', {
        textDocument: { uri: shorthandUri },
        position: { line: 1, character: 3 },
        newName: 'return',
      }),
    ).toThrow(/keyword/);

    // 4. Malformed draft disables both prepareRename and rename.
    const brokenUri = 'file:///workspace/broken.nt';
    const brokenSrc = `on go() {
  count = 1
  say("count") // count
`;
    notify('textDocument/didOpen', {
      textDocument: { uri: brokenUri, version: 1, text: brokenSrc },
    });
    expect(
      request('textDocument/prepareRename', {
        textDocument: { uri: brokenUri },
        position: { line: 1, character: 3 },
      }),
    ).toBeNull();
    expect(() =>
      request('textDocument/rename', {
        textDocument: { uri: brokenUri },
        position: { line: 1, character: 3 },
        newName: 'total',
      }),
    ).toThrow(/syntax errors/);

    // 5. Reserved-name quick fix renames declaration AND callers and picks a free suggestion.
    const qfUri = 'file:///workspace/qf.nt';
    const qfSrc = `fn addValue(x) {
  return x
}

fn add(a, b) {
  return a + b
}

on go() {
  return add(1, 2)
}
`;
    notify('textDocument/didOpen', {
      textDocument: { uri: qfUri, version: 1, text: qfSrc },
    });
    const qfDiags = diagnosticsFor(qfUri);
    const reservedDiag = qfDiags.find(d => d.code === 'reserved public name')!;
    const actions = request<
      {
        edit: {
          changes: Record<
            string,
            {
              newText: string;
              range: {
                end: { character: number; line: number };
                start: { character: number; line: number };
              };
            }[]
          >;
        };
        title: string;
      }[]
    >('textDocument/codeAction', {
      textDocument: { uri: qfUri },
      range: reservedDiag.range,
    });
    expect(actions).toHaveLength(1);
    expect(actions[0]!.title).toContain('addValue2');
    const fixedQf = applyEdits(qfSrc, actions[0]!.edit.changes[qfUri]!);
    expect(fixedQf).toContain('fn addValue2(a, b) {');
    expect(fixedQf).toContain('return addValue2(1, 2)');
  });

  test('renaming and references work cleanly from both .talk callers and .nt Libraries with aliases', () => {
    const { server, request, notify } = createClient();
    const libUri = 'file:///workspace/lib.nt';
    const libSrc = `// line 1 comment
// line 2 comment
/// Doubles n.
fn dbl(n) {
  return n * 2
}

fn quad(n) {
  return dbl(dbl(n))
}
`;
    const talkCallerUri = 'file:///workspace/caller.talk';
    const talkCallerSrc = `use dbl from lib

on go
  return dbl(5)
end go
`;
    const aliasedCallerUri = 'file:///workspace/aliased.talk';
    const aliasedCallerSrc = `use dbl as twice from lib

on go
  return twice(5)
end go
`;

    server.configure({
      manifest: sampleManifest,
      sources: [
        { uri: libUri, text: libSrc, library: 'lib' },
        { uri: talkCallerUri, text: talkCallerSrc },
        { uri: aliasedCallerUri, text: aliasedCallerSrc },
      ],
    });
    notify('textDocument/didOpen', {
      textDocument: { uri: talkCallerUri, version: 1, text: talkCallerSrc },
    });
    notify('textDocument/didOpen', {
      textDocument: { uri: libUri, version: 1, text: libSrc },
    });

    // 1. References and rename started from `.talk` caller map to authored `.nt` ranges without corrupting comments/body.
    const refsFromTalk = request<
      { range: { start: { character: number; line: number } }; uri: string }[]
    >('textDocument/references', {
      textDocument: { uri: talkCallerUri },
      position: { line: 0, character: 5 },
      context: { includeDeclaration: true },
    });
    const libRefs = refsFromTalk
      .filter(r => r.uri === libUri)
      .map(r => r.range.start);
    expect(libRefs).toEqual([
      { line: 3, character: 3 },
      { line: 8, character: 9 },
      { line: 8, character: 13 },
    ]);

    const renameFromTalk = request<{
      changes: Record<
        string,
        {
          newText: string;
          range: {
            end: { character: number; line: number };
            start: { character: number; line: number };
          };
        }[]
      >;
    }>('textDocument/rename', {
      textDocument: { uri: talkCallerUri },
      position: { line: 0, character: 5 },
      newName: 'doubled',
    });
    const editedLibFromTalk = applyEdits(
      libSrc,
      renameFromTalk.changes[libUri]!,
    );
    expect(editedLibFromTalk).toBe(`// line 1 comment
// line 2 comment
/// Doubles n.
fn doubled(n) {
  return n * 2
}

fn quad(n) {
  return doubled(doubled(n))
}
`);

    // 2. Rename started from `.nt` Library updates remote import token `dbl` in `use dbl as twice`, leaving alias `twice` intact!
    const renameFromNt = request<{
      changes: Record<
        string,
        {
          newText: string;
          range: {
            end: { character: number; line: number };
            start: { character: number; line: number };
          };
        }[]
      >;
    }>('textDocument/rename', {
      textDocument: { uri: libUri },
      position: { line: 3, character: 4 },
      newName: 'doubled',
    });
    const editedAliased = applyEdits(
      aliasedCallerSrc,
      renameFromNt.changes[aliasedCallerUri]!,
    );
    expect(editedAliased).toBe(`use doubled as twice from lib

on go
  return twice(5)
end go
`);
  });

  test('supports Milestone 3 use imports, Shapes, and custom Host Manifest Operations in LSP', () => {
    const { server, request, notify, diagnosticsFor } = createClient();
    const customManifest = {
      ...sampleManifest,
      grants: [
        ...sampleManifest.grants,
        {
          name: 'api',
          capability: 'api',
          operations: [
            {
              name: 'status',
              description: 'Returns the current API status.',
              mode: 'immediate' as const,
              ask: 'for' as const,
              args: [],
              result: 'text',
              errors: [],
            },
          ],
        },
      ],
    };
    const uri = 'file:///workspace/m3.nt';
    const src = `use { trim as tidy } from text

/// A request payload.
shape Request = {
  body: text,
}

on handle(req: Request) {
  status = ask api.status()
  say(tidy(req.body) & ":" & status)
}
`;
    server.configure({ manifest: customManifest });
    notify('textDocument/didOpen', {
      textDocument: { uri, version: 1, text: src },
    });

    expect(diagnosticsFor(uri).filter(d => d.severity === 1)).toEqual([]);

    const hover = request<{ contents: { value: string } } | null>(
      'textDocument/hover',
      {
        textDocument: { uri },
        position: { line: 3, character: 8 },
      },
    );
    expect(hover?.contents.value).toContain('shape Request');
    expect(hover?.contents.value).toContain('A request payload.');
  });

  test('renames Shapes across annotations/is/nested definitions, Selector-matched call sites, and use aliases', () => {
    const { server, request, notify } = createClient();
    const uri = 'file:///workspace/m3-rename.nt';
    const src = `use { trim as tidy } from text

shape City = text
shape Trip = {
  from: City,
}

fn validate(v: City) {
  return v is City
}

on ping(x) {
  return tidy(x)
}

on ping(x, to dest) {
  return dest
}

on run(c: City) {
  r1 = call ping("hi")
  r2 = call ping("hi", to: "there")
  return [validate(c), r1, r2]
}
`;
    server.configure({ manifest: sampleManifest });
    notify('textDocument/didOpen', {
      textDocument: { uri, version: 1, text: src },
    });

    // 1. Renaming `shape City` updates declaration, nested shape field, fn param, `is City`, and `on` param.
    const renameShape = request<{
      changes: Record<
        string,
        {
          newText: string;
          range: {
            end: { character: number; line: number };
            start: { character: number; line: number };
          };
        }[]
      >;
    }>('textDocument/rename', {
      textDocument: { uri },
      position: { line: 2, character: 7 },
      newName: 'Town',
    });
    const afterShape = applyEdits(src, renameShape.changes[uri]!);
    expect(afterShape).toContain('shape Town = text');
    expect(afterShape).toContain('from: Town,');
    expect(afterShape).toContain('fn validate(v: Town)');
    expect(afterShape).toContain('return v is Town');
    expect(afterShape).toContain('on run(c: Town)');

    // 2. Renaming `on ping(x)` updates `call ping("hi")` while leaving labelled `ping:to:` untouched!
    const renameHandler = request<{
      changes: Record<
        string,
        {
          newText: string;
          range: {
            end: { character: number; line: number };
            start: { character: number; line: number };
          };
        }[]
      >;
    }>('textDocument/rename', {
      textDocument: { uri },
      position: { line: 11, character: 4 },
      newName: 'echo',
    });
    const afterHandler = applyEdits(src, renameHandler.changes[uri]!);
    expect(afterHandler).toContain('on echo(x)');
    expect(afterHandler).toContain('r1 = call echo("hi")');
    expect(afterHandler).toContain('on ping(x, to dest)');
    expect(afterHandler).toContain('r2 = call ping("hi", to: "there")');

    // 3. Go-to-definition and rename on `use { trim as tidy }` alias works!
    const aliasDef = request<{
      range: { start: { character: number; line: number } };
      uri: string;
    } | null>('textDocument/definition', {
      textDocument: { uri },
      position: { line: 12, character: 10 },
    });
    expect(aliasDef?.uri).toBe(uri);
    expect(aliasDef?.range.start).toEqual({ line: 0, character: 14 });

    const renameAlias = request<{
      changes: Record<
        string,
        {
          newText: string;
          range: {
            end: { character: number; line: number };
            start: { character: number; line: number };
          };
        }[]
      >;
    }>('textDocument/rename', {
      textDocument: { uri },
      position: { line: 12, character: 10 },
      newName: 'clean',
    });
    const afterAlias = applyEdits(src, renameAlias.changes[uri]!);
    expect(afterAlias).toContain('use { trim as clean } from text');
    expect(afterAlias).toContain('return clean(x)');
  });

  test('supports Milestone 4 match, let, comprehensions, collecting, paths, chunks, text patterns, and rename in LSP', () => {
    const { server, request, notify, diagnosticsFor } = createClient();
    const uri = 'file:///workspace/m4.nt';
    const src = `on analyze(order, textLine) {
  let {customer} = order
  match order {
    /customer/tier is tierName => {
      say(tierName)
    }
    _ => say(customer)
  }
  evens = [val * 2 for val in 1..6 if val % 2 == 0]
  for item in evens collecting item + 1 into bumped {
    say(item)
  }
  replace <num: digits> in textLine with \`#\${num}\`
  say([bumped, textLine[word 0], (100 km / 2 hr) as m/s])
}
`;
    server.configure({ manifest: sampleManifest });
    notify('textDocument/didOpen', {
      textDocument: { uri, version: 1, text: src },
    });

    expect(diagnosticsFor(uri)).toEqual([]);

    // Rename `tierName` inside match arm pattern & body.
    const renameTier = request<{
      changes: Record<
        string,
        {
          newText: string;
          range: {
            end: { character: number; line: number };
            start: { character: number; line: number };
          };
        }[]
      >;
    }>('textDocument/rename', {
      textDocument: { uri },
      position: { line: 3, character: 23 },
      newName: 'level',
    });
    const afterTier = applyEdits(src, renameTier.changes[uri]!);
    expect(afterTier).toContain('/customer/tier is level => {');
    expect(afterTier).toContain('say(level)');

    // Rename `bumped` across collecting target and usage.
    const renameBumped = request<{
      changes: Record<
        string,
        {
          newText: string;
          range: {
            end: { character: number; line: number };
            start: { character: number; line: number };
          };
        }[]
      >;
    }>('textDocument/rename', {
      textDocument: { uri },
      position: { line: 9, character: 46 },
      newName: 'shifted',
    });
    const afterBumped = applyEdits(src, renameBumped.changes[uri]!);
    expect(afterBumped).toContain('collecting item + 1 into shifted');
    expect(afterBumped).toContain('say([shifted,');

    // Rename `val` inside comprehension binding, filter, and expression.
    const renameVal = request<{
      changes: Record<
        string,
        {
          newText: string;
          range: {
            end: { character: number; line: number };
            start: { character: number; line: number };
          };
        }[]
      >;
    }>('textDocument/rename', {
      textDocument: { uri },
      position: { line: 8, character: 24 },
      newName: 'n',
    });
    const afterVal = applyEdits(src, renameVal.changes[uri]!);
    expect(afterVal).toContain('evens = [n * 2 for n in 1..6 if n % 2 == 0]');
  });

  test('supports Milestone 5 try/offer/recover, during modifiers, binary patterns, and wait event bindings in LSP', () => {
    const { server, request, notify, diagnosticsFor } = createClient();
    const uri = 'file:///workspace/m5.nt';
    const src = `on error(err) during failedMsg {
  say(failedMsg.name)
}

on handle(buf) {
  try {
    let <<0x01, len: uint8, body: len bytes as text>> = buf
    say(body)
  } offer useVal(val) {
    return val
  } recover {code: "bad"} {
    choose useVal(0)
  } catch err {
    say(err)
  }
}
`;
    server.configure({
      manifest: sampleManifest,
      sources: [{ uri, text: src }],
    });
    notify('textDocument/didOpen', {
      textDocument: { uri, version: 1, text: src },
    });
    expect(diagnosticsFor(uri)).toEqual([]);

    // Rename `failedMsg` across `during` modifier and body usage.
    const renameDuring = request<{
      changes: Record<
        string,
        {
          newText: string;
          range: {
            end: { character: number; line: number };
            start: { character: number; line: number };
          };
        }[]
      >;
    }>('textDocument/rename', {
      textDocument: { uri },
      position: { line: 0, character: 23 },
      newName: 'origin',
    });
    const afterDuring = applyEdits(src, renameDuring.changes[uri]!);
    expect(afterDuring).toContain('on error(err) during origin {');
    expect(afterDuring).toContain('say(origin.name)');

    // Rename `len` across BinaryPattern field binding and size reference.
    const renameLen = request<{
      changes: Record<
        string,
        {
          newText: string;
          range: {
            end: { character: number; line: number };
            start: { character: number; line: number };
          };
        }[]
      >;
    }>('textDocument/rename', {
      textDocument: { uri },
      position: { line: 6, character: 17 },
      newName: 'size',
    });
    const afterLen = applyEdits(src, renameLen.changes[uri]!);
    expect(afterLen).toContain(
      'let <<0x01, size: uint8, body: size bytes as text>> = buf',
    );
  });

  test('renames explicit pass message references and CallStmt result targets in LSP', () => {
    const { server, request, notify, diagnosticsFor } = createClient();
    const uri = 'file:///workspace/pass-and-call.nt';
    const src = `on tick() {
  pass tick
}

on run(f) {
  res = f() and wait
  return res
}
`;
    server.configure({
      manifest: sampleManifest,
      sources: [{ uri, text: src }],
    });
    notify('textDocument/didOpen', {
      textDocument: { uri, version: 1, text: src },
    });
    expect(diagnosticsFor(uri)).toEqual([]);

    const renameTick = request<{
      changes: Record<
        string,
        {
          newText: string;
          range: {
            end: { character: number; line: number };
            start: { character: number; line: number };
          };
        }[]
      >;
    }>('textDocument/rename', {
      textDocument: { uri },
      position: { line: 0, character: 4 },
      newName: 'pulse',
    });
    const afterTick = applyEdits(src, renameTick.changes[uri]!);
    expect(afterTick).toContain('on pulse() {');
    expect(afterTick).toContain('pass pulse');

    const renameRes = request<{
      changes: Record<
        string,
        {
          newText: string;
          range: {
            end: { character: number; line: number };
            start: { character: number; line: number };
          };
        }[]
      >;
    }>('textDocument/rename', {
      textDocument: { uri },
      position: { line: 5, character: 3 },
      newName: 'out',
    });
    const afterRes = applyEdits(src, renameRes.changes[uri]!);
    expect(afterRes).toContain('out = f() and wait');
    expect(afterRes).toContain('return out');
  });

  test('navigates, hovers, finds references, and renames Recovery Offer names, and resolves local `and` in malformed drafts', () => {
    const { server, request, notify, diagnosticsFor } = createClient();
    const offerUri = 'file:///workspace/offers.nt';
    const offerSrc = `on run() {
  try {
    throw {code: "bad"}
  } offer useVal(val) {
    return val
  } recover {code: "bad"} {
    choose useVal(0)
  }
}
`;
    server.configure({
      manifest: sampleManifest,
      sources: [{ uri: offerUri, text: offerSrc }],
    });
    notify('textDocument/didOpen', {
      textDocument: { uri: offerUri, version: 1, text: offerSrc },
    });
    expect(diagnosticsFor(offerUri)).toEqual([]);

    // Definition from `choose useVal(0)` jumps to `offer useVal(val)`.
    const def = request<{
      range: { start: { character: number; line: number } };
      uri: string;
    } | null>('textDocument/definition', {
      textDocument: { uri: offerUri },
      position: { line: 6, character: 12 },
    });
    expect(def?.uri).toBe(offerUri);
    expect(def?.range.start).toEqual({ line: 3, character: 10 });

    // Hover shows the offer signature.
    const hover = request<{ contents: { value: string } } | null>(
      'textDocument/hover',
      {
        textDocument: { uri: offerUri },
        position: { line: 6, character: 12 },
      },
    );
    expect(hover?.contents.value).toContain('offer useVal(val)');

    // References finds both declaration and `choose`.
    const refs = request<{ range: { start: { line: number } } }[]>(
      'textDocument/references',
      {
        textDocument: { uri: offerUri },
        position: { line: 3, character: 12 },
        context: { includeDeclaration: true },
      },
    );
    expect(refs.map(r => r.range.start.line).sort()).toEqual([3, 6]);

    // Rename updates both `offer` and `choose`.
    const renamed = request<{
      changes: Record<
        string,
        {
          newText: string;
          range: {
            end: { character: number; line: number };
            start: { character: number; line: number };
          };
        }[]
      >;
    }>('textDocument/rename', {
      textDocument: { uri: offerUri },
      position: { line: 6, character: 12 },
      newName: 'fallbackVal',
    });
    const afterOffer = applyEdits(offerSrc, renamed.changes[offerUri]!);
    expect(afterOffer).toContain('offer fallbackVal(val)');
    expect(afterOffer).toContain('choose fallbackVal(0)');

    // Malformed draft: `and = 1` resolves go-to-definition from `say(and)` while `and` remains in completions.
    const draftUri = 'file:///workspace/draft-and.nt';
    const draftSrc = 'on start() {\n  and = 1\n  say(and)';
    notify('textDocument/didOpen', {
      textDocument: { uri: draftUri, version: 1, text: draftSrc },
    });
    const draftDef = request<{
      range: { start: { character: number; line: number } };
      uri: string;
    } | null>('textDocument/definition', {
      textDocument: { uri: draftUri },
      position: { line: 2, character: 7 },
    });
    expect(draftDef?.uri).toBe(draftUri);
    expect(draftDef?.range.start).toEqual({ line: 1, character: 2 });

    const completions = request<{ items: { label: string }[] }>(
      'textDocument/completion',
      {
        textDocument: { uri: draftUri },
        position: { line: 2, character: 2 },
      },
    );
    expect(completions.items.some(i => i.label === 'and')).toBe(true);
  });
});
