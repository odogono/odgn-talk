import { describe, expect, test } from 'bun:test';
import { StackEditor } from '../src/editing';
import { createElement, createProject, type Project } from '../src/model';
import { thaw } from '../src/readonly';
import { readProjectFile, writeProjectFile } from '../src/project-file';
import { PlayHost } from '../src/play-host';
import type {
  PlayRequest,
  PlayResponse,
  StoppedRun,
} from '../src/play-protocol';
import type { WatchResult } from '../src/variables';

const createScheduler = () => {
  const queue: { cb: () => void; delay: number; id: number }[] = [];
  let nextId = 1;
  return {
    scheduler: {
      schedule(cb: () => void, delay: number) {
        const id = nextId++;
        queue.push({ id, cb, delay });
        return id;
      },
      cancel(timer: unknown) {
        const index = queue.findIndex(item => item.id === timer);
        if (index >= 0) {
          queue.splice(index, 1);
        }
      },
    },
    drain(limit = 32) {
      let ran = 0;
      while (queue.length && ran < limit) {
        const next = queue.shift()!;
        next.cb();
        ran++;
      }
    },
  };
};

describe('Folio NorthTalk Compact (.nt) integration', () => {
  test('persists per-source syntax and original .nt text across save and reopen', async () => {
    const editor = new StackEditor(createProject('Compact App'));
    const compactBtnScript = `/// Handles clicks on the Go button.
state clicks = 0

on click() {
  clicks += 1
  label = me.label
}
`;
    const compactLib = `/// Doubles a number.
fn doubleValue(n) {
  return n * 2
}
`;
    const talkPageScript = `on openPage
  put 1 into x
end openPage
`;

    editor.edit(({ tree }) => {
      const page = tree.project.pages[0]!;
      tree.setScript(page, talkPageScript);
      const btn = {
        ...createElement('button', 'goBtn'),
        label: 'Launch',
        left: 20,
        top: 20,
        width: 120,
        height: 40,
      };
      tree.insert(page, btn);
      const added = tree.project.pages[0]!.elements[0]!;
      tree.setScript(added, compactBtnScript);
      tree.setScriptSyntax(added, 'compact');
      const lib = tree.addLibrary('mathHelper', compactLib);
      tree.setLibrarySyntax(lib.id!, 'compact');
      const testScript = tree.addTestScript(
        'smoke.test',
        'on testOne() {\n  return 1\n}\n',
      );
      tree.setTestScriptSyntax(testScript.id!, 'compact');
    });

    // Save to `.folio` zip and reopen.
    const bytes = await writeProjectFile(editor.project, new Map());
    const reopened = await readProjectFile(bytes);
    const page = reopened.project.pages[0]!;
    const btn = page.elements[0]!;
    expect(page.scriptSyntax).toBeUndefined();
    expect(page.script).toBe(talkPageScript);
    expect(btn.scriptSyntax).toBe('compact');
    expect(btn.script).toBe(compactBtnScript);
    expect(reopened.project.libraries[0]!.syntax).toBe('compact');
    expect(reopened.project.libraries[0]!.source).toBe(compactLib);
    expect(reopened.project.testScripts[0]!.syntax).toBe('compact');

    // Undo reverts syntax back cleanly.
    editor.undo();
    expect(editor.project.pages[0]!.elements).toHaveLength(0);
    editor.redo();
    expect(editor.project.pages[0]!.elements[0]!.scriptSyntax).toBe('compact');
  });

  test('runs, edits (Punch In), debugs, steps, and watches a real Compact Script with Host Objects and events', () => {
    const editor = new StackEditor(createProject('Interactive Compact'));
    const compactScript = `// Interactive button script in Compact (.nt)
state clicks = 0
state lastSummary = ""

fn pickTag() {
  return 1
}

on click() {
  add = 10
  tags = ["idle", "active", "done"]
  tag = tags[pickTag()]
  clicks += 1
  lastSummary = \`\${me.label}:\${tag}:\${clicks + add}\`
}
`;
    let buttonId = 0;
    editor.edit(({ tree }) => {
      const page = tree.project.pages[0]!;
      const btn = {
        ...createElement('button', 'actionBtn'),
        label: 'Go',
        left: 10,
        top: 10,
        width: 100,
        height: 40,
      };
      tree.insert(page, btn);
      const added = tree.project.pages[0]!.elements[0]!;
      buttonId = added.id!;
      tree.setScript(added, compactScript);
      tree.setScriptSyntax(added, 'compact');
    });

    const events: PlayResponse[] = [];
    const { scheduler, drain } = createScheduler();
    let now = 1_000_000n;
    const host = new PlayHost(reply => events.push(reply.response), {
      scheduler,
      now: () => (now += 1000n),
    });

    let reqId = 1;
    const send = (request: PlayRequest) => {
      host.receive({ id: reqId++, request });
      drain();
    };

    const project = thaw<Project>(editor.snapshot());
    send({
      kind: 'open',
      session: 1,
      project,
      pageIndex: 0,
      seed: 1n,
    });

    // Set a breakpoint on authored line 12 (`tag = tags[pickTag()]`) and line 14 (`lastSummary = ...`).
    send({
      kind: 'breakpoints',
      session: 1,
      breakpoints: [
        { place: { kind: 'script', id: buttonId }, line: 12 },
        { place: { kind: 'script', id: buttonId }, line: 14 },
      ],
    });

    // Click the button Host Object — should hit breakpoint on authored line 12!
    send({
      kind: 'send',
      session: 1,
      pageIndex: 0,
      target: 'actionBtn',
      message: 'click',
    });

    const lastStopped = (): StoppedRun | undefined =>
      [...events]
        .reverse()
        .find(
          (e): e is Extract<PlayResponse, { kind: 'view' }> =>
            e.kind === 'view',
        )?.stoppedRun;

    const stopped1 = lastStopped();
    expect(stopped1).toBeDefined();
    expect(stopped1!.frames[0]!.line).toBe(12);

    // Step INTO `pickTag()` — lands on authored line 6 (`return 1`), with caller at line 12!
    send({ kind: 'statementStep', session: 1, step: 'in' });
    const stoppedIn = lastStopped();
    expect(stoppedIn!.frames[0]!.line).toBe(6);
    expect(stoppedIn!.frames[1]!.line).toBe(12);

    // Resume to breakpoint on authored line 14 (`lastSummary = ...`).
    send({ kind: 'resume', session: 1 });
    const stopped2 = lastStopped();
    expect(stopped2!.frames[0]!.line).toBe(14);

    // Normal user view hides synthetic `_nt_*` temporaries and restores renamed local `add`!
    const localNames = stopped2!.frames[0]!.locals.map(([name]) => name);
    expect(localNames).toContain('add');
    expect(localNames).toContain('tags');
    expect(localNames).toContain('tag');
    expect(localNames.some(n => n.startsWith('_nt_'))).toBe(false);

    // Evaluate Compact watches against Host Object `me.label`, zero-based `tags[0]`, and renamed `add`!
    send({
      kind: 'watches',
      session: 1,
      watches: [
        { id: 1, text: 'me.label' },
        { id: 2, text: 'tags[0]' },
        { id: 3, text: 'add + clicks' },
      ],
    });
    const watches = [...events]
      .reverse()
      .find(
        (e): e is Extract<PlayResponse, { kind: 'watches' }> =>
          e.kind === 'watches',
      )?.results as WatchResult[] | undefined;
    expect(watches).toBeDefined();
    expect(watches!.find(w => w.id === 1)).toMatchObject({
      state: 'value',
      value: { kind: 'plain', text: '"Go"' },
    });
    expect(watches!.find(w => w.id === 2)).toMatchObject({
      state: 'value',
      value: { kind: 'plain', text: '"idle"' },
    });
    expect(watches!.find(w => w.id === 3)).toMatchObject({
      state: 'value',
      value: { kind: 'plain', text: '11' },
    });

    // Resume to completion and verify Script Variables updated via Host Object read!
    send({ kind: 'resume', session: 1 });
    send({ kind: 'variables', session: 1 });
    const vars = [...events]
      .reverse()
      .find(
        (e): e is Extract<PlayResponse, { kind: 'variables' }> =>
          e.kind === 'variables',
      );
    const summaryVar = (vars?.scripts ?? [])
      .flatMap(s => s.vars)
      .find(([name]) => name === 'lastSummary');
    expect(summaryVar?.[1]).toMatchObject({
      kind: 'plain',
      text: '"Go:active:11"',
    });

    // Punch In an edited `.nt` Script (carrying `clicks = 1`) and click again!
    const editedScript = `// Edited live via Punch In
state clicks = 0
state lastSummary = ""

on click() {
  clicks += 10
  lastSummary = \`\${me.label}:\${clicks}\`
}
`;
    send({
      kind: 'breakpoints',
      session: 1,
      breakpoints: [],
    });
    send({
      kind: 'punchIn',
      session: 1,
      place: { kind: 'script', id: buttonId },
      source: editedScript,
    });
    send({
      kind: 'send',
      session: 1,
      pageIndex: 0,
      target: 'actionBtn',
      message: 'click',
    });
    send({ kind: 'variables', session: 1 });
    const varsAfter = [...events]
      .reverse()
      .find(
        (e): e is Extract<PlayResponse, { kind: 'variables' }> =>
          e.kind === 'variables',
      );
    const updatedSummary = (varsAfter?.scripts ?? [])
      .flatMap(s => s.vars)
      .find(([name]) => name === 'lastSummary');
    expect(updatedSummary?.[1]).toMatchObject({
      kind: 'plain',
      text: '"Go:11"',
    });
  });

  test('maps Compact runtime errors in Folio PlaySession to authored .nt lines', () => {
    const editor = new StackEditor(createProject('Error Mapping'));
    const failingScript = `// line 1 comment
// line 2 comment
on click() {
  x = 5
  y = x / 0
}
`;
    editor.edit(({ tree }) => {
      const page = tree.project.pages[0]!;
      const btn = {
        ...createElement('button', 'boomBtn'),
        label: 'Boom',
        left: 0,
        top: 0,
        width: 80,
        height: 30,
      };
      tree.insert(page, btn);
      const added = tree.project.pages[0]!.elements[0]!;
      tree.setScript(added, failingScript);
      tree.setScriptSyntax(added, 'compact');
    });

    const events: PlayResponse[] = [];
    const { scheduler, drain } = createScheduler();
    let now = 1_000_000n;
    const host = new PlayHost(reply => events.push(reply.response), {
      scheduler,
      now: () => (now += 1000n),
    });
    host.receive({
      id: 1,
      request: {
        kind: 'open',
        session: 1,
        project: thaw<Project>(editor.snapshot()),
        pageIndex: 0,
        seed: 1n,
      },
    });
    drain();
    host.receive({
      id: 2,
      request: {
        kind: 'send',
        session: 1,
        pageIndex: 0,
        target: 'boomBtn',
        message: 'click',
      },
    });
    drain();
    const problems = events
      .filter(
        (e): e is Extract<PlayResponse, { kind: 'view' }> => e.kind === 'view',
      )
      .flatMap(e => e.problems);
    expect(problems.length).toBeGreaterThan(0);
    // Authored line 5 (`y = x / 0`), NOT generated `.talk` line 3!
    expect(problems[0]!.line).toBe(5);
  });
});
