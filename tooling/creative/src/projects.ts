// DOM shell for the Project list, earlier versions, banners and file/URL
// actions (#752, #2404). All persistence, multi-tab locking, Add-on
// hydration, version preview/restore and Project transitions live in the
// DOM-free `ProjectWorkspace` (`project-workspace.ts`); this file renders
// its signals and connects buttons, pickers and drag-and-drop to it.
import { computed, effect, signal } from '@preact/signals';
import { byId, h } from './dom';
import { EXAMPLE_PROJECTS } from './examples';
import {
  dropHandle,
  fileAccessSupport,
  onLaunchFiles,
  pickOpenHandles,
  pickSaveHandle,
  type ProjectFileHandle,
} from './file-access';
import { projectForExport } from './images';
import { PROJECT_MIMETYPE } from './project-file';
import {
  byteSize,
  fileErrorName,
  missingNote,
  openInitialProject,
  type InitialProject,
  type ProjectWorkspace,
} from './project-workspace';
import { mountProjectsWindow } from './projects-window';
import { sharedLinkFor } from './shared-link';
import type { StackShell } from './stack';
import { errorNameOf } from './storage';

export { openInitialProject, type InitialProject };

const when = (time: number): string => new Date(time).toLocaleString();

export type ProjectsDeps = {
  /** The slug of an Example Project the page was opened to, if any. */
  exampleSlug?: string;
  /** The `.folio` file URL the page's `?open=` names, if any. */
  openUrl?: string;
  /** The payload of the Shared Link the page's fragment carries, if any. */
  sharedLink?: string;
  shell: StackShell;
  /** Why storage could not open, when there is none. */
  storageError?: unknown;
  workspace: ProjectWorkspace;
};

/** Mounts the Project list, versions panel, banners and file/URL actions. */
export const mountProjects = (deps: ProjectsDeps): void => {
  const { shell, workspace } = deps;
  const editor = shell.editor;
  const disk = fileAccessSupport(window);
  const renamingId = signal<string | undefined>(undefined);
  const confirmingDeleteId = signal<string | undefined>(undefined);

  const drawStorageStatus = async (): Promise<void> => {
    const persisted =
      workspace.stored && navigator.storage?.persisted
        ? await navigator.storage.persisted().catch(() => undefined)
        : undefined;
    byId('persist-status').textContent = !workspace.stored
      ? "This browser won't keep your work here."
      : persisted === undefined
        ? ''
        : persisted
          ? 'Kept by the browser until you clear it.'
          : 'The browser may clear this. Export a copy to keep it.';
    const record = workspace.record.value;
    byId('export-reminder').hidden =
      !record ||
      persisted !== false ||
      (record.exportedAt ?? 0) >= record.modifiedAt;
    if (navigator.storage?.estimate) {
      const estimate = await navigator.storage
        .estimate()
        .catch(() => undefined);
      if (estimate?.usage !== undefined) {
        byId('storage-use').textContent =
          `Using about ${byteSize(estimate.usage)}` +
          (estimate.quota ? ` of ${byteSize(estimate.quota)}` : '') +
          ' kept for this site.';
      }
    }
  };

  /** Asks the browser to keep the data, after the first saved edit. */
  const askPersist = async (): Promise<void> => {
    if (navigator.storage?.persist) {
      await navigator.storage.persist().catch(() => false);
    }
    await drawStorageStatus();
  };

  workspace.setView({
    isListVisible: () => !byId('projects-window').hidden,
    isVersionsVisible: () => !byId('versions-window').hidden,
    onExported: () => void drawStorageStatus(),
    onProjectShown: () => void drawStorageStatus(),
    onRedraw: () => shell.redraw(),
    onSaved: firstSave => {
      if (firstSave) {
        void askPersist();
      } else if (!byId('projects-window').hidden) {
        void drawStorageStatus();
      }
    },
  });

  // Keep shell read-only state and banners in sync with workspace signals.
  effect(() => {
    shell.setReadOnly(workspace.readOnly.value);
  });

  effect(() => {
    const editing = workspace.editing.value;
    const orphaned = workspace.orphaned.value;
    byId('readonly-banner').hidden = editing || orphaned;
    byId('orphan-banner').hidden = !orphaned;
    (byId('restore-version') as HTMLButtonElement).disabled = !editing;
  });

  effect(() => {
    const currentPreview = workspace.preview.value;
    byId('preview-note').hidden = !currentPreview;
    if (currentPreview) {
      byId('preview-text').textContent =
        `Viewing the version from ${when(currentPreview.savedAt)} — ` +
        'nothing you see here is being saved.';
    }
  });

  effect(() => {
    const state = workspace.saveState.value;
    const editing = workspace.editing.value;
    byId('save-status').textContent = !workspace.stored
      ? 'Not kept by this browser'
      : !editing
        ? 'Read-only'
        : {
            saved: 'Saved',
            dirty: 'Unsaved changes',
            saving: 'Saving…',
            failed: "Couldn't save",
          }[state];
  });

  effect(() => {
    const error = workspace.saveError.value;
    byId('save-banner').hidden = !error;
    if (error) {
      byId('save-banner-text').textContent = error.message;
      byId('save-banner-details').textContent = error.details;
    }
  });

  effect(() => {
    const text = workspace.notice.value;
    byId('notice-banner').hidden = text === undefined;
    if (text !== undefined) {
      byId('notice-text').textContent = text;
    }
  });

  effect(() => {
    const prompt = workspace.copyPrompt.value;
    byId('copy-banner').hidden = !prompt;
    if (prompt) {
      byId('copy-banner-text').textContent =
        `You already have a copy of ${prompt.name}.`;
    }
  });

  effect(() => {
    const diskFile = workspace.diskFile.value;
    const editing = workspace.editing.value;
    const previewing = !!workspace.preview.value;
    const save = byId('save-file') as HTMLButtonElement;
    const saveAs = byId('save-file-as') as HTMLButtonElement;
    save.hidden = !disk.save;
    saveAs.hidden = !disk.save;
    byId('save-file-rule').hidden = !disk.save;
    // Only the editing tab writes a Project's file; a read-only copy
    // could be older than the one being edited. Export still downloads.
    save.disabled = !editing || previewing;
    saveAs.disabled = save.disabled;
    save.title = diskFile
      ? `Save back to ${diskFile.stamp.name}`
      : 'Save to a file on disk';
    byId('file-access-status').textContent = !disk.save
      ? "This browser can't save back to an opened file, so Export " +
        'downloads a copy and Import opens one.'
      : diskFile
        ? `Save writes this Project back to “${diskFile.stamp.name}”.`
        : 'This browser can save back to a file on disk: use ' +
          'Save As… once, then Save.';
  });

  if (!workspace.stored) {
    byId('storage-banner').hidden = false;
    byId('storage-banner-details').textContent =
      `${errorNameOf(deps.storageError)}: ` +
      (deps.storageError instanceof Error ? deps.storageError.message : '');
  }

  // A placeholder's Info offers to load its Add-on again, asking to trust
  // a Project Add-on first; the Project is read again, as on opening.
  document.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLElement>(
      '[data-load-add-on]',
    );
    if (button) {
      void workspace.reloadAddOns();
    }
  });

  byId('notice-close').addEventListener('click', () => {
    workspace.dismissNotice();
  });

  document.addEventListener('visibilitychange', () => {
    void workspace.setHidden(document.visibilityState === 'hidden');
  });

  /** Downloads a stable copy of the in-memory Project and its asset bytes. */
  const exportNow = async (): Promise<void> => {
    try {
      const built = await workspace.buildProjectFile();
      const url = URL.createObjectURL(
        new Blob([built.file as Uint8Array<ArrayBuffer>], {
          type: PROJECT_MIMETYPE,
        }),
      );
      const link = h('a', {
        href: url,
        download: `${built.project.name || 'Project'}.folio`,
      });
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      workspace.showNotice(
        `Exported ${built.project.name} (${byteSize(built.file.length)}).${missingNote(built.missingNames)}`,
      );
      await workspace.markFileSaved(built);
    } catch (error) {
      workspace.showNotice(
        `Couldn't export: ${error instanceof Error ? error.message : ''} (${errorNameOf(error)})`,
      );
    }
  };
  for (const button of document.querySelectorAll('[data-export-now]')) {
    button.addEventListener('click', () => void exportNow());
  }

  /** Save As: choose the file, then save to it. Cancelling is silent. */
  const saveAsToDisk = async (): Promise<void> => {
    let handle: ProjectFileHandle | undefined;
    try {
      handle = await pickSaveHandle(
        window,
        `${editor.project.name || 'Project'}.folio`,
      );
    } catch (error) {
      workspace.showNotice(
        `Couldn't save to a file: ${error instanceof Error ? error.message : ''} (${fileErrorName(error)})`,
      );
      return;
    }
    if (handle) {
      await workspace.saveToDisk(handle);
    }
  };

  byId('save-file').addEventListener('click', () => {
    const current = workspace.diskFile.value;
    void (current
      ? workspace.saveToDisk(current.handle, current.stamp)
      : saveAsToDisk());
  });
  byId('save-file-as').addEventListener('click', () => void saveAsToDisk());
  byId('free-space').addEventListener(
    'click',
    () => void workspace.freeSpace(),
  );
  byId('show-storage-use').addEventListener('click', () => {
    byId('projects-window').hidden = false;
    void drawStorageStatus();
  });

  const openInputPicker = (): void => {
    // No accept filter: custom Project extensions must remain pickable on iOS.
    const picker = h('input', { type: 'file' }) as HTMLInputElement;
    picker.addEventListener(
      'change',
      () =>
        void workspace.importFiles(
          [...(picker.files ?? [])].map(file => ({ file })),
        ),
    );
    picker.click();
  };
  byId('import-project').addEventListener('click', () => {
    if (!disk.open) {
      openInputPicker();
      return;
    }
    // Where the browser has the file picker that returns handles, an
    // opened Project can later be saved back to the same file. Any
    // failure but a cancellation falls back to the plain picker.
    void (async () => {
      let handles: ProjectFileHandle[] | undefined;
      try {
        handles = await pickOpenHandles(window);
      } catch {
        openInputPicker();
        return;
      }
      if (!handles) {
        return;
      }
      const entries = [];
      for (const handle of handles) {
        entries.push({ file: await handle.getFile(), handle });
      }
      await workspace.importFiles(entries);
    })().catch(error =>
      workspace.showNotice(`Couldn't import: ${String(error)}`),
    );
  });

  byId('projects-window').addEventListener('dragover', event => {
    if (event.dataTransfer?.types.includes('Files')) {
      event.preventDefault();
    }
  });
  byId('projects-window').addEventListener('drop', event => {
    if (!event.dataTransfer?.files.length) {
      return;
    }
    event.preventDefault();
    const transfer = event.dataTransfer;
    void (async () => {
      const entries: { file: File; handle?: ProjectFileHandle }[] = [];
      const items = [...transfer.items].filter(item => item.kind === 'file');
      if (items.length === transfer.files.length) {
        for (const [index, item] of items.entries()) {
          const handle = await dropHandle(item);
          entries.push({
            file: transfer.files[index]!,
            ...(handle ? { handle } : {}),
          });
        }
      } else {
        entries.push(...[...transfer.files].map(file => ({ file })));
      }
      await workspace.importFiles(entries);
    })();
  });

  // Project files opened from the operating system, in the installed
  // app (#823): the manifest's file handler launches or focuses this
  // page, and the files arrive here with handles for Save.
  onLaunchFiles(window, handles => {
    void (async () => {
      const entries = [];
      for (const handle of handles) {
        entries.push({ file: await handle.getFile(), handle });
      }
      await workspace.importFiles(entries);
    })().catch(error =>
      workspace.showNotice(`Couldn't import: ${String(error)}`),
    );
  });

  /** Copies the Shared Link for the Project on the desk (#1678). */
  const shareLink = async (): Promise<void> => {
    editor.finishPendingEdit();
    let link: string;
    try {
      link = await sharedLinkFor(
        projectForExport(editor.capture().project),
        location.href,
      );
    } catch (error) {
      workspace.showNotice(
        `Couldn't share: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    try {
      await navigator.clipboard.writeText(link);
      workspace.showNotice(
        'Copied a link to this Project. Anyone who opens it gets their own copy.',
      );
    } catch {
      workspace.showNotice(`Copy this link to share the Project: ${link}`);
    }
  };
  byId('share-link').addEventListener('click', () => void shareLink());
  byId('open-my-copy').addEventListener(
    'click',
    () => void workspace.chooseCopy('mine'),
  );
  byId('open-fresh-copy').addEventListener(
    'click',
    () => void workspace.chooseCopy('fresh'),
  );

  byId('back-to-latest').addEventListener('click', () => {
    workspace.exitPreview();
  });
  byId('restore-version').addEventListener('click', () => {
    void workspace
      .restoreVersion()
      .catch(error => workspace.showNotice(String(error)));
  });
  byId('edit-here').addEventListener('click', () => {
    void workspace.takeOver();
  });
  byId('keep-as-new').addEventListener('click', () => {
    void workspace
      .keepAsNew()
      .catch(error => workspace.showNotice(String(error)));
  });

  const toggleWindow = (id: string, draw: () => Promise<void>): void => {
    const win = byId(id);
    win.hidden = !win.hidden;
    if (!win.hidden) {
      void draw();
    }
  };
  byId('show-projects').addEventListener('click', () =>
    toggleWindow('projects-window', async () => {
      await workspace.refreshList(true);
      (byId('new-project') as HTMLButtonElement).disabled = false;
      await drawStorageStatus();
    }),
  );
  byId('close-projects').addEventListener('click', () => {
    byId('projects-window').hidden = true;
  });
  byId('show-versions').addEventListener('click', () =>
    toggleWindow('versions-window', () => workspace.refreshVersions(true)),
  );
  byId('close-versions').addEventListener('click', () => {
    byId('versions-window').hidden = true;
  });
  byId('new-project').addEventListener(
    'click',
    () => void workspace.newProject('blank'),
  );
  byId('new-music-project').addEventListener(
    'click',
    () => void workspace.newProject('music'),
  );

  mountProjectsWindow(
    {
      examples: byId('example-list'),
      projects: byId('project-list'),
      versions: byId('version-list'),
    },
    {
      actions: {
        backToLatest: () => workspace.exitPreview(),
        cancel: () => {
          renamingId.value = undefined;
          confirmingDeleteId.value = undefined;
        },
        confirmDelete: id => {
          confirmingDeleteId.value = id;
          renamingId.value = undefined;
        },
        delete: id => {
          void workspace
            .deleteProject(id)
            .catch(error => workspace.showNotice(String(error)))
            .finally(() => {
              if (confirmingDeleteId.value === id) {
                confirmingDeleteId.value = undefined;
              }
            });
        },
        duplicate: id => {
          void workspace
            .duplicateProject(id)
            .catch(error => workspace.showNotice(String(error)));
        },
        open: id => void workspace.openProject(id),
        openExample: example => void workspace.openExampleFile(example.slug),
        previewVersion: version =>
          void workspace.previewVersion(version.seq, version.savedAt),
        // The field stays until the list shows the new name.
        rename: (id, title) =>
          void workspace.renameProject(id, title).finally(() => {
            if (renamingId.value === id) {
              renamingId.value = undefined;
            }
          }),
        startRename: id => {
          renamingId.value = id;
          confirmingDeleteId.value = undefined;
        },
      },
      examples: EXAMPLE_PROJECTS,
      state: {
        confirmingDeleteId,
        currentId: workspace.currentId,
        editing: workspace.editing,
        orphaned: workspace.orphaned,
        previewSeq: computed(() => workspace.preview.value?.seq),
        records: workspace.records,
        renamingId,
        stored: workspace.stored,
        versions: workspace.versions,
      },
    },
  );

  void workspace.hydrateInitial();
  void workspace.refreshList();
  void workspace.refreshVersions();
  void drawStorageStatus();
  if (deps.exampleSlug) {
    void workspace.openExampleFile(deps.exampleSlug);
  } else if (deps.openUrl) {
    void workspace.openUrlFile(deps.openUrl);
  } else if (deps.sharedLink) {
    void workspace.openSharedLink(deps.sharedLink);
  }
};
