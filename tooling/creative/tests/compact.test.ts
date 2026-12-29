import { describe, expect, test } from 'bun:test';
import { StackEditor } from '../src/editing';
import { createElement, createProject, type Project } from '../src/model';
import { thaw } from '../src/readonly';
import {
  CURRENT_FORMAT,
  migrateProjectJson,
  readProjectFile,
  serializeProject,
  writeProjectFile,
} from '../src/project-file';
import { PlayHost } from '../src/play-host';
import { runProjectTests } from '../src/test-runner';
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
      const grp = createElement('group', 'panelGroup');
      tree.insert(page, grp);
      const added = tree.project.pages[0]!.elements[0]!;
      const addedGroup = tree.project.pages[0]!.elements[1]!;
      tree.setScript(added, compactBtnScript);
      tree.setScriptSyntax(added, 'compact');
      tree.setScript(addedGroup, 'on click() {\n  return 1\n}\n');
      tree.setScriptSyntax(addedGroup, 'compact');
      const lib = tree.addLibrary('mathHelper', compactLib);
      tree.setLibrarySyntax(lib.id!, 'compact');
      const testScript = tree.addTestScript(
        'smoke.test',
        'on testOne() {\n  return 1\n}\n',
      );
      tree.setTestScriptSyntax(testScript.id!, 'compact');
    });

    // Save to `.folio` zip and reopen (format 13 preserves Group scriptSyntax too).
    const serialized = serializeProject(editor.project);
    expect(serialized.format).toBe(CURRENT_FORMAT);
    expect(CURRENT_FORMAT).toBe(13);
    const bytes = await writeProjectFile(editor.project, new Map());
    const reopened = await readProjectFile(bytes);
    const page = reopened.project.pages[0]!;
    const btn = page.elements[0]!;
    const grp = page.elements[1]!;
    expect(page.scriptSyntax).toBeUndefined();
    expect(page.script).toBe(talkPageScript);
    expect(btn.scriptSyntax).toBe('compact');
    expect(btn.script).toBe(compactBtnScript);
    expect(grp.scriptSyntax).toBe('compact');
    expect(grp.script).toBe('on click() {\n  return 1\n}\n');
    expect(reopened.project.libraries[0]!.syntax).toBe('compact');
    expect(reopened.project.libraries[0]!.source).toBe(compactLib);
    expect(reopened.project.testScripts[0]!.syntax).toBe('compact');

    // Format-12 files migrate cleanly to format 13.
    const v12 = { ...serialized, format: 12 };
    expect(migrateProjectJson(v12).format).toBe(13);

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

  test('maps failed Compact Punch In LoadError lines through candidate map while preserving running map', () => {
    const editor = new StackEditor(createProject('Punch In Failure'));
    const initialScript = `// shift 1
// shift 2
on click() {
  x = 10
  y = x / 0
}
`;
    let buttonId = 0;
    editor.edit(({ tree }) => {
      const page = tree.project.pages[0]!;
      const btn = {
        ...createElement('button', 'punchBtn'),
        label: 'Punch',
        left: 0,
        top: 0,
        width: 80,
        height: 30,
      };
      tree.insert(page, btn);
      const added = tree.project.pages[0]!.elements[0]!;
      buttonId = added.id!;
      tree.setScript(added, initialScript);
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

    send({
      kind: 'open',
      session: 1,
      project: thaw<Project>(editor.snapshot()),
      pageIndex: 0,
      seed: 1n,
    });

    // Punch In a Compact script that transpiles cleanly but fails Core load at
    // authored line 5 (duplicate `const dup` after three comment lines).
    const brokenPunch = `// c1
// c2
// c3
const dup = 1
const dup = 2
on click() {
  return dup
}
`;
    send({
      kind: 'punchIn',
      session: 1,
      place: { kind: 'script', id: buttonId },
      source: brokenPunch,
    });

    const punchProblems = events
      .filter(
        (e): e is Extract<PlayResponse, { kind: 'view' }> => e.kind === 'view',
      )
      .flatMap(e => e.problems);
    expect(punchProblems.length).toBe(1);
    expect(punchProblems[0]!.line).toBe(5);

    // Still-running original script keeps its original source map (line 5).
    const beforeClick = punchProblems.length;
    send({
      kind: 'send',
      session: 1,
      pageIndex: 0,
      target: 'punchBtn',
      message: 'click',
    });
    const allProblems = events
      .filter(
        (e): e is Extract<PlayResponse, { kind: 'view' }> => e.kind === 'view',
      )
      .flatMap(e => e.problems);
    expect(allProblems.length).toBeGreaterThan(beforeClick);
    expect(allProblems[beforeClick]!.line).toBe(5);
  });

  test('runProjectTests maps Compact test runtime errors (line + col) and LoadErrors to authored positions', async () => {
    const editor = new StackEditor(createProject('Compact Tests'));
    editor.edit(({ tree }) => {
      const rt = tree.addTestScript(
        'math.test',
        [
          '// shift 1',
          '// shift 2',
          'on testDivZero() {',
          '  n = 10',
          '  bad = n / 0',
          '}',
          '',
        ].join('\n'),
      );
      tree.setTestScriptSyntax(rt.id!, 'compact');

      const loadBad = tree.addTestScript(
        'dup.test',
        [
          '// shift 1',
          '// shift 2',
          'const dup = 1',
          'const dup = 2',
          'on testDup() {',
          '  return dup',
          '}',
          '',
        ].join('\n'),
      );
      tree.setTestScriptSyntax(loadBad.id!, 'compact');
    });

    const results = await runProjectTests(editor.project);
    const rtResult = results.find(r => r.script.name === 'math.test')!;
    expect(rtResult.ok).toBe(false);
    // Authored line 5: `  bad = n / 0` -> `/` is at col 11 (NOT generated `put n / 0 into bad` col 7!).
    expect(rtResult.at).toEqual({ line: 5, col: 11 });

    const dupResult = results.find(r => r.script.name === 'dup.test')!;
    expect(dupResult.ok).toBe(false);
    expect(dupResult.at.line).toBe(4);
    expect(dupResult.problems[0]).toContain('line 4:');
  });

  test('PlayHost runs Milestone 3 Compact set and send between Folio elements', () => {
    const editor = new StackEditor(createProject('Compact M3 Folio'));
    const senderScript = `on click() {
  set me.label = "Sent"
  send receiverBtn.updateLabel("Delivered")
}
`;
    const receiverScript = `on updateLabel(next) {
  set me.label = next
}
`;
    editor.edit(({ tree }) => {
      const page = tree.project.pages[0]!;
      tree.insert(page, {
        ...createElement('button', 'senderBtn'),
        label: 'Send',
        left: 10,
        top: 10,
        width: 100,
        height: 32,
      });
      const sender = tree.project.pages[0]!.elements[0]!;
      tree.setScript(sender, senderScript);
      tree.setScriptSyntax(sender, 'compact');

      tree.insert(page, {
        ...createElement('button', 'receiverBtn'),
        label: 'Waiting',
        left: 120,
        top: 10,
        width: 120,
        height: 32,
      });
      const receiver = tree.project.pages[0]!.elements[1]!;
      tree.setScript(receiver, receiverScript);
      tree.setScriptSyntax(receiver, 'compact');
    });

    const events: PlayResponse[] = [];
    const { scheduler, drain } = createScheduler();
    let now = 1_000_000n;
    const host = new PlayHost(reply => events.push(reply.response), {
      scheduler,
      now: () => (now += 1000n),
    });

    let reqId = 1;
    const dispatch = (request: PlayRequest) => {
      host.receive({ id: reqId++, request });
      drain();
    };

    dispatch({
      kind: 'open',
      session: 1,
      project: thaw<Project>(editor.snapshot()),
      pageIndex: 0,
      seed: 1n,
    });
    dispatch({
      kind: 'send',
      session: 1,
      pageIndex: 0,
      target: 'senderBtn',
      message: 'click',
    });

    const lastView = [...events]
      .reverse()
      .find(
        (e): e is Extract<PlayResponse, { kind: 'view' }> => e.kind === 'view',
      );
    expect(lastView).toBeDefined();
    expect(lastView!.problems).toEqual([]);
    const senderEl = lastView!.elements.find(
      e => e.element.name === 'senderBtn',
    )?.element;
    const receiverEl = lastView!.elements.find(
      e => e.element.name === 'receiverBtn',
    )?.element;
    expect(senderEl?.kind === 'button' && senderEl.label).toBe('Sent');
    expect(receiverEl?.kind === 'button' && receiverEl.label).toBe('Delivered');
  });

  test('end-to-end Folio port exercises Milestones 1–5 Host mutation, library imports, concurrency, persistence, and mixed-syntax test discovery without duplicates', async () => {
    const editor = new StackEditor(createProject('Full Compact Port'));
    const badgeLib = `/// Formats a status badge label from a count.
shape Status = { label: text, count: number }

fn formatBadge(status: Status) {
  match status.count {
    0 => return \`\${status.label}: idle\`
    n where n >= 2 => return \`\${status.label}: busy (\${n})\`
    n => return \`\${status.label}: active (\${n})\`
  }
}
`;
    const workerBtnScript = `on compute(n) {
  return n * 2
}
`;
    const mainBtnScript = `use { formatBadge } from badges

state runs = 0

on click() {
  runs += 1
  scores = wait all {
    wait send workerBtn.compute(runs)
    wait send workerBtn.compute(runs + 1)
  }
  total = scores[0] + scores[1]
  labelText = formatBadge({label: "Batch", count: runs})
  set me.label = \`\${labelText} = \${total}\`
  send statusBtn.showStatus(labelText)
}
`;
    const statusBtnScript = `on showStatus(textVal) {
  try {
    set me.label = textVal
  } catch _ {
    set me.label = "Error"
  }
}
`;
    const talkTest = `on testTalkBaseline
  put 2 + 2 into n
  if n <> 4 then throw "bad"
end testTalkBaseline
`;
    const compactTest = `use { formatBadge } from badges

on testCompactBadge() {
  out = formatBadge({label: "Job", count: 3})
  if out != "Job: busy (3)" {
    throw "unexpected badge"
  }
}
`;

    editor.edit(({ tree }) => {
      const lib = tree.addLibrary('badges', badgeLib);
      tree.setLibrarySyntax(lib.id!, 'compact');

      const page = tree.project.pages[0]!;
      tree.insert(page, {
        ...createElement('button', 'mainBtn'),
        label: 'Run',
        left: 10,
        top: 10,
        width: 140,
        height: 36,
      });
      tree.insert(page, {
        ...createElement('button', 'workerBtn'),
        label: 'Worker',
        left: 160,
        top: 10,
        width: 100,
        height: 36,
      });
      tree.insert(page, {
        ...createElement('button', 'statusBtn'),
        label: 'Idle',
        left: 270,
        top: 10,
        width: 140,
        height: 36,
      });
      const [mainBtn, workerBtn, statusBtn] = tree.project.pages[0]!.elements;
      tree.setScript(mainBtn!, mainBtnScript);
      tree.setScriptSyntax(mainBtn!, 'compact');
      tree.setScript(workerBtn!, workerBtnScript);
      tree.setScriptSyntax(workerBtn!, 'compact');
      tree.setScript(statusBtn!, statusBtnScript);
      tree.setScriptSyntax(statusBtn!, 'compact');

      tree.addTestScript('baseline.test', talkTest);
      const ntTest = tree.addTestScript('badge.test', compactTest);
      tree.setTestScriptSyntax(ntTest.id!, 'compact');
    });

    // Save and reopen `.folio` format 13 archive — original `.nt` text stays intact.
    const archive = await writeProjectFile(editor.project, new Map());
    const reopened = await readProjectFile(archive);
    expect(reopened.project.libraries[0]!.source).toBe(badgeLib);
    expect(reopened.project.pages[0]!.elements[0]!.script).toBe(mainBtnScript);

    // Run through PlayHost: two clicks update labels via Library + Join + set + send.
    const events: PlayResponse[] = [];
    const { scheduler, drain } = createScheduler();
    let now = 1_000_000n;
    const host = new PlayHost(reply => events.push(reply.response), {
      scheduler,
      now: () => (now += 1000n),
    });
    let reqId = 1;
    const dispatch = (request: PlayRequest) => {
      host.receive({ id: reqId++, request });
      drain();
    };
    dispatch({
      kind: 'open',
      session: 1,
      project: reopened.project,
      pageIndex: 0,
      seed: 1n,
    });
    dispatch({
      kind: 'send',
      session: 1,
      pageIndex: 0,
      target: 'mainBtn',
      message: 'click',
    });
    dispatch({
      kind: 'send',
      session: 1,
      pageIndex: 0,
      target: 'mainBtn',
      message: 'click',
    });

    const lastView = [...events]
      .reverse()
      .find(
        (e): e is Extract<PlayResponse, { kind: 'view' }> => e.kind === 'view',
      );
    expect(lastView?.problems).toEqual([]);
    const mainEl = lastView!.elements.find(
      e => e.element.name === 'mainBtn',
    )?.element;
    const statusEl = lastView!.elements.find(
      e => e.element.name === 'statusBtn',
    )?.element;
    expect(mainEl?.kind === 'button' && mainEl.label).toBe(
      'Batch: busy (2) = 10',
    );
    expect(statusEl?.kind === 'button' && statusEl.label).toBe(
      'Batch: busy (2)',
    );

    // Verify mixed `.talk` + `.nt` test discovery runs exactly 2 tests with no duplicates.
    const testResults = await runProjectTests(reopened.project);
    expect(testResults.map(r => r.script.name).sort()).toEqual([
      'badge.test',
      'baseline.test',
    ]);
    expect(testResults.every(r => r.ok)).toBe(true);
  });
});
