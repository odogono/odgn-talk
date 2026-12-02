import { expect, test } from 'bun:test';
import { type Timers } from '../src/autosave';
import {
  lockNameFor,
  type LockManagerLike,
  type ProjectChannel,
  type ProjectMessage,
} from '../src/edit-lock';
import { createProject, type Project } from '../src/model';
import { sha256Hex } from '../src/project-file';
import {
  LOST_EDITORSHIP,
  openInitialProject,
  ProjectWorkspace,
  type ProjectWorkspaceOptions,
  type WorkspaceAddOns,
} from '../src/project-workspace';
import { thaw, type DeepReadonly } from '../src/readonly';
import { openProjectStorage } from '../src/storage';
import { createFakeIdb } from './fake-indexeddb';

const acceptMedia = async (): Promise<void> => {};

const makeWorkspace = (
  options: Omit<ProjectWorkspaceOptions, 'decodeImage' | 'decodeSound'> &
    Partial<Pick<ProjectWorkspaceOptions, 'decodeImage' | 'decodeSound'>>,
): ProjectWorkspace =>
  new ProjectWorkspace({
    decodeImage: acceptMedia,
    decodeSound: acceptMedia,
    ...options,
  });

const quotaError = (): DOMException =>
  new DOMException('The quota has been exceeded.', 'QuotaExceededError');

/** Timers a test advances by hand. */
const fakeTimers = () => {
  let now = 0;
  let next = 1;
  const pending = new Map<number, { at: number; run: () => void }>();
  const timers = {
    setTimeout: (run: () => void, ms: number) => {
      const id = next++;
      pending.set(id, { at: now + ms, run });
      return id;
    },
    clearTimeout: (id: number) => {
      pending.delete(id);
    },
  } as unknown as Timers;
  const tick = (ms: number): void => {
    const until = now + ms;
    for (;;) {
      const due = [...pending.entries()]
        .filter(([, timer]) => timer.at <= until)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) {
        break;
      }
      pending.delete(due[0]);
      now = due[1].at;
      due[1].run();
    }
    now = until;
  };
  return { timers, tick };
};

/** One origin's Web Locks, seen by several tabs (clients). */
const fakeLockOrigin = () => {
  const held = new Map<string, { clientId: string }>();
  const waiters = new Map<string, (() => void)[]>();
  const wake = (name: string): void => {
    for (const run of waiters.get(name) ?? []) {
      run();
    }
    waiters.set(name, []);
  };
  const forClient = (clientId: string): LockManagerLike => ({
    query: async () => ({
      held: [...held.entries()].map(([name, lock]) => ({
        name,
        clientId: lock.clientId,
      })),
    }),
    request: async (name, options, callback) => {
      for (;;) {
        const holder = held.get(name);
        if (!holder) {
          held.set(name, { clientId });
          try {
            return await callback({ name });
          } finally {
            if (held.get(name)?.clientId === clientId) {
              held.delete(name);
              wake(name);
            }
          }
        }
        if (options.ifAvailable) {
          return callback(null);
        }
        if (options.steal) {
          held.delete(name);
          continue;
        }
        await new Promise<void>(resolve => {
          const queue = waiters.get(name) ?? [];
          queue.push(resolve);
          waiters.set(name, queue);
        });
      }
    },
  });
  return { forClient };
};

/** A BroadcastChannel hub: each endpoint hears the others, never itself. */
const fakeChannels = (count: number): ProjectChannel[] => {
  const endpoints: { handlers: Set<(m: ProjectMessage) => void> }[] =
    Array.from({ length: count }, () => ({ handlers: new Set() }));
  return endpoints.map((endpoint, index) => ({
    close: () => {},
    listen: handler => {
      endpoint.handlers.add(handler);
      return () => endpoint.handlers.delete(handler);
    },
    post: message => {
      endpoints.forEach((other, otherIndex) => {
        if (otherIndex !== index) {
          for (const handler of other.handlers) {
            handler(message);
          }
        }
      });
    },
  }));
};

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
};

const renameInEditor = (workspace: ProjectWorkspace, name: string): void => {
  const edit = workspace.editor.startEdit();
  edit.change(({ tree }) => tree.setProjectName(name));
  edit.finish();
};

const flushMicrotasks = async (turns = 6): Promise<void> => {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
};

test('multi-tab takeover flushes tab A, makes it read-only, and loads its save in tab B', async () => {
  const fake = createFakeIdb();
  const storage = await openProjectStorage(fake.factory);
  const initialA = await openInitialProject(storage);
  const initialB = await openInitialProject(storage);
  const origin = fakeLockOrigin();
  const [channelA, channelB] = fakeChannels(2) as [
    ProjectChannel,
    ProjectChannel,
  ];
  const { timers } = fakeTimers();

  const tabA = makeWorkspace({
    initial: initialA,
    storage,
    locks: origin.forClient('tab-a'),
    channel: channelA,
    timers,
    takeoverWaitMs: 50,
  });
  const tabB = makeWorkspace({
    initial: initialB,
    storage,
    locks: origin.forClient('tab-b'),
    channel: channelB,
    timers,
    takeoverWaitMs: 50,
  });

  try {
    expect(await tabA.start()).toBe(true);
    expect(await tabB.start()).toBe(false);
    expect(tabA.editing.value).toBe(true);
    expect(tabA.readOnly.value).toBe(false);
    expect(tabB.editing.value).toBe(false);
    expect(tabB.readOnly.value).toBe(true);

    // Tab A makes an edit (dirty, not yet flushed to storage).
    renameInEditor(tabA, 'Edited in A');
    expect(tabA.autosaveDirty).toBe(true);

    // Tab B takes over: A flushes its edit and becomes read-only; B loads it.
    expect(await tabB.takeOver()).toBe(true);
    expect(tabA.editing.value).toBe(false);
    expect(tabA.readOnly.value).toBe(true);
    expect(tabA.autosaveDirty).toBe(false);
    expect(tabB.editing.value).toBe(true);
    expect(tabB.readOnly.value).toBe(false);
    expect(tabB.editor.project.name).toBe('Edited in A');
  } finally {
    tabB.dispose();
    tabA.dispose();
  }
});

test('takeOver drops a stale load when the user switches Projects mid-hydration', async () => {
  const fake = createFakeIdb();
  const storage = await openProjectStorage(fake.factory);
  const recordA = await storage.saveProject(undefined, createProject('Alpha'));
  const recordC = await storage.saveProject(undefined, createProject('Gamma'));
  const loadedA = await storage.loadProject(recordA.id);
  const origin = fakeLockOrigin();
  const [channelA, channelB] = fakeChannels(2) as [
    ProjectChannel,
    ProjectChannel,
  ];
  const { timers } = fakeTimers();

  const tabA = makeWorkspace({
    initial: {
      id: recordA.id,
      migrated: false,
      project: loadedA.project,
      record: loadedA.record,
    },
    storage,
    locks: origin.forClient('tab-a'),
    channel: channelA,
    timers,
    takeoverWaitMs: 50,
  });

  const gateA = deferred<void>();
  const hydrationStarted = deferred<void>();
  const addOnsB: WorkspaceAddOns = {
    loadProject: async (project: DeepReadonly<Project>) => {
      if (project.name === 'Alpha updated') {
        hydrationStarted.resolve();
        await gateA.promise;
      }
      return { problems: [], project: thaw<Project>(project) };
    },
  };
  const tabB = makeWorkspace({
    initial: {
      id: recordA.id,
      migrated: false,
      project: thaw<Project>(loadedA.project),
      record: loadedA.record,
    },
    storage,
    locks: origin.forClient('tab-b'),
    channel: channelB,
    timers,
    takeoverWaitMs: 50,
    addOns: addOnsB,
  });

  try {
    expect(await tabA.start()).toBe(true);
    expect(await tabB.start()).toBe(false);
    renameInEditor(tabA, 'Alpha updated');

    const taking = tabB.takeOver();
    await hydrationStarted.promise;

    // While takeOver's Add-on hydration for Alpha is in flight, switch to Gamma.
    expect(await tabB.openProject(recordC.id)).toBe(true);
    expect(tabB.currentId.value).toBe(recordC.id);
    expect(tabB.editor.project.name).toBe('Gamma');

    // Now Alpha's hydration finishes; it must not overwrite Gamma.
    gateA.resolve();
    expect(await taking).toBe(false);
    expect(tabB.currentId.value).toBe(recordC.id);
    expect(tabB.editor.project.name).toBe('Gamma');
    expect(tabB.editing.value).toBe(true);
  } finally {
    tabB.dispose();
    tabA.dispose();
  }
});

test('LOST_EDITORSHIP reports the error, drops editing, and preserves hasUnsafeChanges', async () => {
  const fake = createFakeIdb();
  const storage = await openProjectStorage(fake.factory);
  const initial = await openInitialProject(storage);
  const origin = fakeLockOrigin();
  const { timers, tick } = fakeTimers();

  const workspace = makeWorkspace({
    initial,
    storage,
    locks: origin.forClient('tab-a'),
    timers,
  });

  let releaseThief!: () => void;
  try {
    expect(await workspace.start()).toBe(true);
    renameInEditor(workspace, 'Unsaved work');
    expect(workspace.autosaveDirty).toBe(true);

    // Another tab steals the Web Lock directly without notifying tab A.
    const stolen = deferred<void>();
    const thief = origin.forClient('tab-thief');
    void thief.request(lockNameFor(initial.id), { steal: true }, async () => {
      stolen.resolve();
      await new Promise<void>(resolve => {
        releaseThief = resolve;
      });
    });
    await stolen.promise;

    // Autosave fires and catches the stolen lock via stillEditing().
    tick(1000);
    await workspace.flush();

    expect(workspace.editing.value).toBe(false);
    expect(workspace.readOnly.value).toBe(true);
    expect(workspace.saveState.value).toBe('failed');
    expect(workspace.saveError.value?.lostEditorship).toBe(true);
    expect(workspace.saveError.value?.details).toContain(LOST_EDITORSHIP);
    expect(workspace.hasUnsafeChanges).toBe(true);

    // Switching away and taking over are both blocked while unsaved work is unprotected.
    const other = await storage.saveProject(undefined, createProject('Other'));
    expect(await workspace.openProject(other.id)).toBe(false);
    expect(await workspace.takeOver()).toBe(false);
    expect(workspace.currentId.value).toBe(initial.id);
    expect(workspace.editor.project.name).toBe('Unsaved work');

    // Once exported, taking over succeeds without losing unprotected work.
    const built = await workspace.buildProjectFile();
    await workspace.markFileSaved(built);
    expect(workspace.hasUnsafeChanges).toBe(false);
    const taking = workspace.takeOver();
    tick(1000);
    expect(await taking).toBe(true);
    expect(workspace.editing.value).toBe(true);
    expect(workspace.editor.project.name).toBe('Untitled');
  } finally {
    releaseThief?.();
    workspace.dispose();
  }
});

test('quota failure preserves hasUnsafeChanges until exported', async () => {
  let overQuota = false;
  const fake = createFakeIdb({
    failPuts: store =>
      overQuota && store === 'versions' ? quotaError() : undefined,
  });
  const storage = await openProjectStorage(fake.factory);
  const initial = await openInitialProject(storage);
  const other = await storage.saveProject(undefined, createProject('Other'));
  const { timers, tick } = fakeTimers();

  const workspace = makeWorkspace({
    initial,
    storage,
    timers,
  });

  try {
    expect(await workspace.start()).toBe(true);
    overQuota = true;
    renameInEditor(workspace, 'Important unsaved edit');

    tick(1000);
    await workspace.flush();

    expect(workspace.saveState.value).toBe('failed');
    expect(workspace.saveError.value?.lostEditorship).toBe(false);
    expect(workspace.saveError.value?.message).toContain('full');
    expect(workspace.hasUnsafeChanges).toBe(true);

    // Attempting to switch Projects refuses and keeps the unsaved edit.
    expect(await workspace.openProject(other.id)).toBe(false);
    expect(workspace.currentId.value).toBe(initial.id);
    expect(workspace.editor.project.name).toBe('Important unsaved edit');
    expect(workspace.notice.value).toContain('Export a copy first');

    // Exporting marks this exact revision safe, allowing the switch.
    const built = await workspace.buildProjectFile();
    await workspace.markFileSaved(built);
    expect(workspace.hasUnsafeChanges).toBe(false);

    overQuota = false;
    expect(await workspace.openProject(other.id)).toBe(true);
    expect(workspace.currentId.value).toBe(other.id);
    expect(workspace.editor.project.name).toBe('Other');
  } finally {
    workspace.dispose();
  }
});

test('mid-switch Add-on hydration race keeps current edits on the desk', async () => {
  const fake = createFakeIdb();
  const storage = await openProjectStorage(fake.factory);
  const initial = await openInitialProject(storage);
  const target = await storage.saveProject(undefined, createProject('Target'));

  const hydrationGate = deferred<void>();
  const hydrationStarted = deferred<void>();
  const workspace = makeWorkspace({
    initial,
    storage,
    addOns: {
      loadProject: async project => {
        if (project.name === 'Target') {
          hydrationStarted.resolve();
          await hydrationGate.promise;
        }
        return { problems: [], project: thaw<Project>(project) };
      },
    },
  });

  try {
    expect(await workspace.start()).toBe(true);
    const switching = workspace.openProject(target.id);
    await hydrationStarted.promise;

    // Author edits the current Project while Target's Add-ons are loading.
    renameInEditor(workspace, 'Edited during switch');

    hydrationGate.resolve();
    expect(await switching).toBe(false);
    expect(workspace.currentId.value).toBe(initial.id);
    expect(workspace.editor.project.name).toBe('Edited during switch');
    expect(workspace.notice.value).toContain(
      'Your current edits stay on the desk',
    );
  } finally {
    workspace.dispose();
  }
});

test('followLatest drops stale loads on Project switch and waits while hidden', async () => {
  const fake = createFakeIdb();
  const storage = await openProjectStorage(fake.factory);
  const recordA = await storage.saveProject(undefined, createProject('Alpha'));
  const recordC = await storage.saveProject(undefined, createProject('Gamma'));
  const loadedA = await storage.loadProject(recordA.id);
  const origin = fakeLockOrigin();
  const [channelA, channelB] = fakeChannels(2) as [
    ProjectChannel,
    ProjectChannel,
  ];
  const { timers } = fakeTimers();

  const tabA = makeWorkspace({
    initial: {
      id: recordA.id,
      migrated: false,
      project: loadedA.project,
      record: loadedA.record,
    },
    storage,
    locks: origin.forClient('tab-a'),
    channel: channelA,
    timers,
  });

  let holdFollow = false;
  const followGate = deferred<void>();
  const followStarted = deferred<void>();
  const tabB = makeWorkspace({
    initial: {
      id: recordA.id,
      migrated: false,
      project: thaw<Project>(loadedA.project),
      record: loadedA.record,
    },
    storage,
    locks: origin.forClient('tab-b'),
    channel: channelB,
    timers,
    addOns: {
      loadProject: async project => {
        if (holdFollow && project.name === 'Alpha v3') {
          followStarted.resolve();
          await followGate.promise;
        }
        return { problems: [], project: thaw<Project>(project) };
      },
    },
  });

  try {
    expect(await tabA.start()).toBe(true);
    expect(await tabB.start()).toBe(false);

    // While tab B is hidden, tab A's save is not loaded until tab B shows.
    await tabB.setHidden(true);
    renameInEditor(tabA, 'Alpha v2');
    await tabA.flush();
    await flushMicrotasks(12);
    expect(tabB.editor.project.name).toBe('Alpha');

    await tabB.setHidden(false);
    expect(tabB.editor.project.name).toBe('Alpha v2');

    // Now hold followLatest mid-hydration while tab B switches to Gamma.
    holdFollow = true;
    renameInEditor(tabA, 'Alpha v3');
    await tabA.flush();
    await followStarted.promise;

    expect(await tabB.openProject(recordC.id)).toBe(true);
    expect(tabB.currentId.value).toBe(recordC.id);
    expect(tabB.editor.project.name).toBe('Gamma');

    followGate.resolve();
    await flushMicrotasks(12);
    expect(tabB.currentId.value).toBe(recordC.id);
    expect(tabB.editor.project.name).toBe('Gamma');
  } finally {
    tabB.dispose();
    tabA.dispose();
  }
});

test('version preview, exitPreview, and restoreVersion', async () => {
  const fake = createFakeIdb();
  const storage = await openProjectStorage(fake.factory);
  const record = await storage.saveProject(
    undefined,
    createProject('Version 1'),
    {
      now: 1000,
    },
  );
  const loaded = await storage.loadProject(record.id);
  const posted: ProjectMessage[] = [];
  const [channelA, channelObserver] = fakeChannels(2) as [
    ProjectChannel,
    ProjectChannel,
  ];
  channelObserver.listen(m => posted.push(m));

  const workspace = makeWorkspace({
    initial: {
      id: record.id,
      migrated: false,
      project: loaded.project,
      record: loaded.record,
    },
    storage,
    channel: channelA,
  });

  try {
    expect(await workspace.start()).toBe(true);

    renameInEditor(workspace, 'Version 2');
    await workspace.flush();
    expect(workspace.record.value?.seq).toBe(2);

    // Preview version 1: read-only, preview signal set, desk shows Version 1.
    expect(await workspace.previewVersion(1, 1000)).toBe(true);
    expect(workspace.preview.value?.seq).toBe(1);
    expect(workspace.readOnly.value).toBe(true);
    expect(workspace.editor.project.name).toBe('Version 1');

    // Back to latest restores Version 2 and re-enables editing.
    workspace.exitPreview();
    expect(workspace.preview.value).toBeUndefined();
    expect(workspace.readOnly.value).toBe(false);
    expect(workspace.editor.project.name).toBe('Version 2');

    // Preview version 1 again and restore it as version 3.
    expect(await workspace.previewVersion(1, 1000)).toBe(true);
    expect(await workspace.restoreVersion()).toBe(true);
    expect(workspace.preview.value).toBeUndefined();
    expect(workspace.readOnly.value).toBe(false);
    expect(workspace.editor.project.name).toBe('Version 1');
    expect(workspace.record.value?.seq).toBe(3);
    expect(posted).toContainEqual({
      type: 'saved',
      projectId: record.id,
      seq: 3,
    });

    // Version 2 is still in history so restore can itself be undone.
    const versions = await storage.listVersions(record.id);
    expect(versions.map(v => v.seq)).toEqual([3, 2, 1]);
  } finally {
    workspace.dispose();
  }
});

test('previewVersion drops a stale load if the author edits during hydration', async () => {
  const fake = createFakeIdb();
  const storage = await openProjectStorage(fake.factory);
  const record = await storage.saveProject(undefined, createProject('Old'), {
    now: 1000,
  });
  const loaded = await storage.loadProject(record.id);
  const gate = deferred<void>();
  const started = deferred<void>();

  const workspace = makeWorkspace({
    initial: {
      id: record.id,
      migrated: false,
      project: loaded.project,
      record: loaded.record,
    },
    storage,
    addOns: {
      loadProject: async project => {
        if (project.name === 'Old') {
          started.resolve();
          await gate.promise;
        }
        return { problems: [], project: thaw<Project>(project) };
      },
    },
  });

  try {
    expect(await workspace.start()).toBe(true);
    renameInEditor(workspace, 'Current');
    await workspace.flush();

    const previewing = workspace.previewVersion(1, 1000);
    await started.promise;

    renameInEditor(workspace, 'Edited while preview loading');
    gate.resolve();

    expect(await previewing).toBe(false);
    expect(workspace.preview.value).toBeUndefined();
    expect(workspace.editor.project.name).toBe('Edited while preview loading');
    expect(workspace.notice.value).toContain(
      'Your current edits stay on the desk',
    );
  } finally {
    workspace.dispose();
  }
});

test('hydrateInitial drops stale Add-on hydration when the author edits first', async () => {
  const fake = createFakeIdb();
  const storage = await openProjectStorage(fake.factory);
  const project = createProject('With Add-on');
  project.addOns = [{ id: 'https://example.test/a', version: '1.0.0' }];
  const record = await storage.saveProject(undefined, project);
  const loaded = await storage.loadProject(record.id);
  const gate = deferred<void>();
  const started = deferred<void>();

  const workspace = makeWorkspace({
    initial: {
      id: record.id,
      migrated: false,
      project: loaded.project,
      record: loaded.record,
    },
    storage,
    addOns: {
      loadProject: async p => {
        started.resolve();
        await gate.promise;
        return { problems: [], project: thaw<Project>(p) };
      },
    },
  });

  try {
    expect(await workspace.start()).toBe(true);
    const hydrating = workspace.hydrateInitial();
    await started.promise;

    renameInEditor(workspace, 'Renamed before hydration finished');
    gate.resolve();
    await hydrating;

    expect(workspace.editor.project.name).toBe(
      'Renamed before hydration finished',
    );
  } finally {
    workspace.dispose();
  }
});

test('deleted in another tab orphans the workspace and keepAsNew recovers it', async () => {
  const fake = createFakeIdb();
  const storage = await openProjectStorage(fake.factory);
  const initial = await openInitialProject(storage);
  const [channelA, channelB] = fakeChannels(2) as [
    ProjectChannel,
    ProjectChannel,
  ];

  const workspace = makeWorkspace({
    initial,
    storage,
    channel: channelA,
  });

  try {
    expect(await workspace.start()).toBe(true);
    renameInEditor(workspace, 'Kept copy');

    channelB.post({ type: 'deleted', projectId: initial.id });
    expect(workspace.orphaned.value).toBe(true);
    expect(workspace.hasUnsafeChanges).toBe(true);

    await workspace.keepAsNew();
    expect(workspace.orphaned.value).toBe(false);
    expect(workspace.currentId.value).not.toBe(initial.id);
    expect(workspace.editor.project.name).toBe('Kept copy');
    expect(workspace.hasUnsafeChanges).toBe(false);
  } finally {
    workspace.dispose();
  }
});

test('openProject keeps a newer edit made while storage.loadProject is paused', async () => {
  const fake = createFakeIdb();
  const storage = await openProjectStorage(fake.factory);
  const initial = await openInitialProject(storage);
  const target = await storage.saveProject(undefined, createProject('Target'));
  const { timers } = fakeTimers();

  const readStarted = deferred<void>();
  const readGate = deferred<void>();
  const realLoad = storage.loadProject.bind(storage);
  storage.loadProject = async id => {
    if (id === target.id) {
      readStarted.resolve();
      await readGate.promise;
    }
    return realLoad(id);
  };

  const workspace = makeWorkspace({ initial, storage, timers });
  try {
    expect(await workspace.start()).toBe(true);
    const opening = workspace.openProject(target.id);
    await readStarted.promise;

    // Author edits A while B is still being read from storage.
    renameInEditor(workspace, 'Edited during read');
    readGate.resolve();

    expect(await opening).toBe(false);
    expect(workspace.currentId.value).toBe(initial.id);
    expect(workspace.editor.project.name).toBe('Edited during read');
  } finally {
    workspace.dispose();
  }
});

test('pending takeOver on A cannot make B writable when another tab holds B', async () => {
  const fake = createFakeIdb();
  const storage = await openProjectStorage(fake.factory);
  const recordA = await storage.saveProject(undefined, createProject('Alpha'));
  const recordB = await storage.saveProject(undefined, createProject('Beta'));
  const loadedA = await storage.loadProject(recordA.id);
  const loadedB = await storage.loadProject(recordB.id);
  const origin = fakeLockOrigin();
  const [channelHolderA, channelHolderB, channelUser] = fakeChannels(3) as [
    ProjectChannel,
    ProjectChannel,
    ProjectChannel,
  ];
  const { timers, tick } = fakeTimers();

  // Holder A holds Alpha (frozen: ignores takeover messages so timeout waits).
  const holderA = origin.forClient('holder-a');
  const heldA = deferred<void>();
  let releaseA!: () => void;
  void holderA.request(lockNameFor(recordA.id), {}, async () => {
    heldA.resolve();
    await new Promise<void>(resolve => {
      releaseA = resolve;
    });
  });
  await heldA.promise;
  void channelHolderA;

  // Holder B holds Beta.
  const tabHolderB = makeWorkspace({
    initial: {
      id: recordB.id,
      migrated: false,
      project: loadedB.project,
      record: loadedB.record,
    },
    storage,
    locks: origin.forClient('holder-b'),
    channel: channelHolderB,
    timers,
  });

  const user = makeWorkspace({
    initial: {
      id: recordA.id,
      migrated: false,
      project: loadedA.project,
      record: loadedA.record,
    },
    storage,
    locks: origin.forClient('user'),
    channel: channelUser,
    timers,
    takeoverWaitMs: 500,
  });

  try {
    expect(await tabHolderB.start()).toBe(true);
    expect(await user.start()).toBe(false);

    // Start taking over A, then switch to B before the takeover timeout fires.
    const takingA = user.takeOver();
    await flushMicrotasks();
    expect(await user.openProject(recordB.id)).toBe(true);
    expect(user.currentId.value).toBe(recordB.id);
    expect(user.editing.value).toBe(false);

    // Advance past the takeover timeout; B must remain read-only.
    tick(600);
    expect(await takingA).toBe(false);
    expect(user.currentId.value).toBe(recordB.id);
    expect(user.editing.value).toBe(false);
    expect(user.readOnly.value).toBe(true);
  } finally {
    releaseA?.();
    user.dispose();
    tabHolderB.dispose();
  }
});

test('restoreVersion prepares before writing so exitPreview cannot split desk and storage', async () => {
  const fake = createFakeIdb();
  const storage = await openProjectStorage(fake.factory);
  const record = await storage.saveProject(undefined, createProject('V1'), {
    now: 1000,
  });
  const loaded = await storage.loadProject(record.id);
  const posted: ProjectMessage[] = [];
  const [channelA, channelObserver] = fakeChannels(2) as [
    ProjectChannel,
    ProjectChannel,
  ];
  channelObserver.listen(m => posted.push(m));

  let holdRestoreHydration = false;
  const started = deferred<void>();
  const gate = deferred<void>();
  const workspace = makeWorkspace({
    initial: {
      id: record.id,
      migrated: false,
      project: loaded.project,
      record: loaded.record,
    },
    storage,
    channel: channelA,
    addOns: {
      loadProject: async project => {
        if (holdRestoreHydration && project.name === 'V1') {
          started.resolve();
          await gate.promise;
        }
        return { problems: [], project: thaw<Project>(project) };
      },
    },
  });

  try {
    expect(await workspace.start()).toBe(true);
    renameInEditor(workspace, 'V2');
    await workspace.flush();
    posted.length = 0;

    expect(await workspace.previewVersion(1, 1000)).toBe(true);
    holdRestoreHydration = true;
    const restoring = workspace.restoreVersion();
    await started.promise;

    // Author clicks Back to latest while restore is still hydrating V1.
    workspace.exitPreview();
    gate.resolve();

    expect(await restoring).toBe(false);
    expect(workspace.editor.project.name).toBe('V2');
    // Storage must still have V2 as latest (no premature restore write).
    const reopened = await storage.loadProject(record.id);
    expect(reopened.project.name).toBe('V2');
    expect(reopened.record.seq).toBe(2);
    expect(posted).toEqual([]);
  } finally {
    workspace.dispose();
  }
});

test('loadAssets decodes stored media through explicit in-process decoders', async () => {
  const fake = createFakeIdb();
  const storage = await openProjectStorage(fake.factory);
  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0]);
  const hash = await sha256Hex(pngBytes);
  const project = createProject('With Image');
  project.assets.push({
    name: 'pic',
    hash,
    mediaType: 'image/png',
    size: pngBytes.length,
    fileName: 'pic.png',
  });
  const record = await storage.saveProject(undefined, project, {
    assets: new Map([
      [hash, { blob: new Blob([pngBytes]), mediaType: 'image/png' }],
    ]),
  });
  const loaded = await storage.loadProject(record.id);

  let decodedImages = 0;
  const workspace = makeWorkspace({
    initial: {
      id: record.id,
      migrated: false,
      project: loaded.project,
      record: loaded.record,
    },
    storage,
    decodeImage: async () => {
      decodedImages++;
    },
  });

  try {
    expect(await workspace.start()).toBe(true);
    await workspace.loadAssets(workspace.editor.project);
    expect(decodedImages).toBe(1);
    expect(workspace.images.bytes.get(hash)).toEqual(pngBytes);
  } finally {
    workspace.dispose();
  }
});
