// DOM-free orchestration of Project persistence, multi-tab locking, Add-on
// trust/hydration, version preview/restore, disk handles, and URL/Shared Link
// opening (#2404). Every Project transition goes through one stamped pipeline
// so stale loads from slow storage, Add-ons or multi-tab messages never
// overwrite newer work.
import { computed, signal, type ReadonlySignal } from '@preact/signals-core';
import { type AddOnLoader, type AddOnProblem } from './add-ons/loader';
import { projectWithAddOns } from './add-ons/project';
import { addOnsToAsk } from './add-ons/signing';
import { TrustStore } from './add-ons/trust';
import {
  Autosave,
  failureMessage,
  type AutosaveState,
  type Timers,
} from './autosave';
import { createFromBase } from './base-projects';
import {
  EditLock,
  type LockManagerLike,
  type ProjectChannel,
  type ProjectMessage,
} from './edit-lock';
import { StackEditor } from './editing';
import { EXAMPLE_PROJECTS } from './examples';
import {
  FileAccessError,
  saveToHandle,
  stampOfFile,
  type FileStamp,
  type ProjectFileHandle,
} from './file-access';
import {
  ImageAssets,
  importImage,
  projectForExport,
  storageAsset,
  type ImageDecoder,
} from './images';
import {
  createProject,
  type AddOnRef,
  type BaseProjectName,
  type Project,
} from './model';
import { fetchExampleFile, fetchProjectFile, fileNameOf } from './open-url';
import { readProjectFile, sha256Hex, writeProjectFile } from './project-file';
import { thaw, type DeepReadonly } from './readonly';
import { readSharedLink } from './shared-link';
import { importSound, isSoundAsset, type SoundDecoder } from './sounds';
import {
  errorNameOf,
  StorageError,
  type LoadedProject,
  type ProjectFileHandleRecord,
  type ProjectRecord,
  type ProjectStorage,
  type VersionInfo,
} from './storage';

const UNTITLED = 'Untitled';

/** Thrown by a save that finds this tab no longer holds the edit lock. */
export const LOST_EDITORSHIP = 'EditorshipLostError';

/** The Project to open on start, from storage (see `openInitialProject`). */
export type InitialProject = {
  id: string;
  migrated: boolean;
  /** Said to the author when their last Project could not be opened. */
  notice?: string;
  project: Project;
  record?: ProjectRecord;
};

/**
 * Opens the last Project used, else the most recently changed, else a new
 * stored "Untitled". A Project that cannot be opened (damaged, gone, or
 * from a newer app) is never overwritten: a notice says why and a new
 * Project opens instead. Without storage the new Project is in memory only.
 */
export const openInitialProject = async (
  storage: ProjectStorage | undefined,
): Promise<InitialProject> => {
  if (!storage) {
    return {
      id: `unsaved-${crypto.randomUUID()}`,
      migrated: false,
      project: createProject(UNTITLED),
    };
  }
  const records = await storage.listProjects();
  const lastId = await storage.lastProjectId();
  const candidate = records.find(record => record.id === lastId) ?? records[0];
  if (candidate) {
    try {
      const loaded = await storage.loadProject(candidate.id);
      return {
        id: candidate.id,
        migrated: loaded.migrated,
        project: loaded.project,
        record: loaded.record,
      };
    } catch (error) {
      const notice =
        error instanceof Error
          ? error.message
          : 'The Project could not be opened.';
      const project = createProject(UNTITLED);
      const record = await storage.saveProject(undefined, project);
      await storage.setLastProjectId(record.id);
      return { id: record.id, migrated: false, notice, project, record };
    }
  }
  const project = createProject(UNTITLED);
  const record = await storage.saveProject(undefined, project);
  await storage.setLastProjectId(record.id);
  return { id: record.id, migrated: false, project, record };
};

export const byteSize = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

export const missingNote = (missingNames: string[]): string =>
  missingNames.length
    ? ` Missing assets kept as placeholders: ${missingNames.join(', ')}.`
    : '';

export const fileErrorName = (error: unknown): string =>
  error instanceof FileAccessError ? error.errorName : errorNameOf(error);

export type PreviewState = {
  latest: DeepReadonly<Project>;
  savedAt: number;
  seq: number;
};

export type SaveErrorInfo = {
  details: string;
  lostEditorship: boolean;
  message: string;
};

export type DiskFileState = {
  handle: ProjectFileHandle;
  stamp: FileStamp;
};

export type CopySource = {
  fileName: string;
  load: () => Promise<Uint8Array>;
  /** How notices name what was opened. */
  name: string;
  /** The key the copy is remembered under, such as `example:tetris`. */
  source: string;
};

export type BuiltProjectFile = {
  file: Uint8Array;
  id: string;
  missingNames: string[];
  project: DeepReadonly<Project>;
  source: { contentState: number; generation: number };
};

export type WorkspaceAddOns = {
  askToTrust?: (refs: readonly AddOnRef[]) => Promise<boolean>;
  loader?: AddOnLoader;
  /** Overrides `projectWithAddOns(project, loader)` in tests. */
  loadProject?: (
    project: DeepReadonly<Project>,
  ) => Promise<{ problems: readonly AddOnProblem[]; project: Project }>;
  trust?: TrustStore;
};

export type WorkspaceViewHooks = {
  isListVisible?: () => boolean;
  isVersionsVisible?: () => boolean;
  onExported?: () => void;
  onProjectShown?: () => void;
  onRedraw?: () => void;
  onSaved?: (firstSave: boolean) => void;
};

export type ProjectWorkspaceOptions = {
  addOns?: WorkspaceAddOns;
  autosave?: { delayMs?: number; maxDelayMs?: number };
  channel?: ProjectChannel;
  createBase?: typeof createFromBase;
  decodeImage: ImageDecoder;
  decodeSound: SoundDecoder;
  editor?: StackEditor;
  images?: ImageAssets;
  initial: InitialProject;
  locks?: LockManagerLike;
  storage?: ProjectStorage;
  takeoverWaitMs?: number;
  timers?: Timers;
};

type EditorStamp = ReturnType<StackEditor['stamp']>;

type TransitionStamp = {
  editor: EditorStamp;
  id: string;
  token: number;
};

const asProjectHandle = (
  found: ProjectFileHandleRecord,
): DiskFileState | undefined => {
  const handle = found.handle as ProjectFileHandle | undefined;
  if (
    !handle ||
    handle.kind !== 'file' ||
    typeof handle.getFile !== 'function' ||
    typeof handle.createWritable !== 'function'
  ) {
    return undefined;
  }
  return {
    handle,
    stamp: {
      name: found.name,
      ...(found.lastModified === undefined
        ? {}
        : { lastModified: found.lastModified }),
      ...(found.size === undefined ? {} : { size: found.size }),
    },
  };
};

export class ProjectWorkspace {
  readonly editor: StackEditor;
  readonly images: ImageAssets;
  readonly storage: ProjectStorage | undefined;

  readonly #channel: ProjectChannel | undefined;
  readonly #lock: EditLock;
  readonly #autosave: Autosave;
  readonly #trust: TrustStore;
  readonly #askToTrust: (refs: readonly AddOnRef[]) => Promise<boolean>;
  readonly #loadAddOns: (
    project: DeepReadonly<Project>,
  ) => Promise<{ problems: readonly AddOnProblem[]; project: Project }>;
  readonly #createBase: typeof createFromBase;
  readonly #decodeImage: ImageDecoder;
  readonly #decodeSound: SoundDecoder;
  readonly #initialMigrated: boolean;
  readonly #unlisten: (() => void) | undefined;

  readonly #currentId;
  readonly #record;
  readonly #preview = signal<PreviewState | undefined>(undefined);
  readonly #orphaned = signal(false);
  readonly #editing = signal(false);
  readonly #lockBusy = signal(0);
  readonly #records = signal<readonly ProjectRecord[]>([]);
  readonly #versions = signal<readonly VersionInfo[]>([]);
  readonly #saveState = signal<AutosaveState>('saved');
  readonly #saveError = signal<SaveErrorInfo | undefined>(undefined);
  readonly #diskFile = signal<DiskFileState | undefined>(undefined);
  readonly #notice = signal<string | undefined>(undefined);
  readonly #copyPrompt = signal<{ name: string } | undefined>(undefined);

  readonly currentId: ReadonlySignal<string>;
  readonly record: ReadonlySignal<ProjectRecord | undefined>;
  readonly preview: ReadonlySignal<PreviewState | undefined>;
  readonly orphaned: ReadonlySignal<boolean>;
  readonly editing: ReadonlySignal<boolean>;
  readonly readOnly: ReadonlySignal<boolean>;
  readonly records: ReadonlySignal<readonly ProjectRecord[]>;
  readonly versions: ReadonlySignal<readonly VersionInfo[]>;
  readonly saveState: ReadonlySignal<AutosaveState>;
  readonly saveError: ReadonlySignal<SaveErrorInfo | undefined>;
  readonly diskFile: ReadonlySignal<DiskFileState | undefined>;
  readonly notice: ReadonlySignal<string | undefined>;
  readonly copyPrompt: ReadonlySignal<{ name: string } | undefined>;

  #view: WorkspaceViewHooks = {};
  #firstSave = true;
  #safeContent: number;
  #pendingDisk:
    { handle: ProjectFileHandle; id: string; stamp: FileStamp } | undefined;
  #copyChoice:
    { fresh: () => Promise<void>; mine: () => Promise<void> } | undefined;
  #importing = false;
  #switching = false;
  #restoring = false;
  #behind = false;
  #following = false;
  #hidden = false;
  #transitionToken = 0;

  constructor(options: ProjectWorkspaceOptions) {
    this.storage = options.storage;
    this.editor = options.editor ?? new StackEditor(options.initial.project);
    this.images = options.images ?? new ImageAssets();
    this.#channel = options.channel;
    this.#createBase = options.createBase ?? createFromBase;
    this.#decodeImage = options.decodeImage;
    this.#decodeSound = options.decodeSound;
    this.#initialMigrated = options.initial.migrated;

    const addOns = options.addOns;
    this.#trust = addOns?.trust ?? new TrustStore();
    this.#askToTrust = addOns?.askToTrust ?? (() => Promise.resolve(false));
    this.#loadAddOns = addOns?.loadProject
      ? addOns.loadProject
      : addOns?.loader
        ? project => projectWithAddOns(project, addOns.loader!)
        : async project => ({ problems: [], project: thaw<Project>(project) });

    this.#currentId = signal(options.initial.id);
    this.#record = signal<ProjectRecord | undefined>(options.initial.record);
    this.#safeContent = this.editor.contentState;
    if (options.initial.notice) {
      this.#notice.value = options.initial.notice;
    }

    this.currentId = this.#currentId;
    this.record = this.#record;
    this.preview = this.#preview;
    this.orphaned = this.#orphaned;
    this.editing = this.#editing;
    this.readOnly = computed(
      () =>
        !this.#editing.value ||
        !!this.#preview.value ||
        this.#lockBusy.value > 0,
    );
    this.records = this.#records;
    this.versions = this.#versions;
    this.saveState = this.#saveState;
    this.saveError = this.#saveError;
    this.diskFile = this.#diskFile;
    this.notice = this.#notice;
    this.copyPrompt = this.#copyPrompt;

    this.#autosave = new Autosave(() => this.#save(), {
      ...options.autosave,
      timers: options.timers,
      onError: error => {
        const lost = errorNameOf(error) === LOST_EDITORSHIP;
        this.#saveError.value = {
          lostEditorship: lost,
          message: `${lost ? "Couldn't save: another tab took over editing." : failureMessage(error)} Your work is still here — export a copy to keep it.`,
          details: `${errorNameOf(error)}: ${error instanceof Error ? error.message : ''}`,
        };
      },
      onSaved: () => {
        this.#saveError.value = undefined;
        const first = this.#firstSave;
        this.#firstSave = false;
        this.#view.onSaved?.(first);
        void this.refreshList();
        void this.refreshVersions();
      },
      onState: state => {
        this.#saveState.value = state;
      },
    });
    this.#autosave.setEnabled(false);

    this.#lock = new EditLock(
      options.locks,
      options.channel,
      {
        flush: () => this.#autosave.flush(),
        onEditing: editing => this.#applyEditing(editing),
      },
      {
        ...(options.takeoverWaitMs === undefined
          ? {}
          : { takeoverWaitMs: options.takeoverWaitMs }),
        ...(options.timers === undefined ? {} : { timers: options.timers }),
      },
    );

    this.editor.onChange = () => {
      if (!this.#preview.value && !this.#orphaned.value) {
        this.#autosave.markDirty();
      }
    };

    this.#unlisten = this.#channel?.listen(message =>
      this.#onChannelMessage(message),
    );
  }

  get stored(): boolean {
    return !!this.storage;
  }

  get autosaveDirty(): boolean {
    return this.#autosave.dirty;
  }

  get hasUnsafeChanges(): boolean {
    return (
      (this.#autosave.dirty || !this.storage || this.#orphaned.value) &&
      this.editor.contentState !== this.#safeContent
    );
  }

  /** Attaches view hooks (redraw, storage-status updates, visibility checks). */
  setView(view: WorkspaceViewHooks): void {
    this.#view = view;
  }

  showNotice(text: string): void {
    this.#notice.value = text;
  }

  dismissNotice(): void {
    this.#notice.value = undefined;
  }

  /** Acquires the edit lock for the initial Project and enables autosave. */
  async start(): Promise<boolean> {
    const editing = await this.#lock.acquire(this.#currentId.value);
    this.#editing.value = editing;
    this.#autosave.setEnabled(editing && !!this.storage);
    return editing;
  }

  /**
   * Hydrates the opening Project's Add-ons and assets, remembers it as last
   * used, loads its disk handle, and saves a migrated Project as a new
   * version.
   */
  async hydrateInitial(): Promise<void> {
    const id = this.#currentId.value;
    void this.storage?.setLastProjectId(id).catch(() => {});
    void this.loadDiskFile(id);
    const tasks: Promise<unknown>[] = [];
    if (this.editor.project.addOns?.length) {
      tasks.push(this.#hydrateInPlace({ preserveSafe: true }));
    }
    tasks.push(
      this.loadAssets(this.editor.project)
        .then(() => this.#view.onRedraw?.())
        .catch(error => this.showNotice(String(error))),
    );
    if (this.#initialMigrated && this.#lock.editing && this.storage) {
      // Save the migrated model, keeping the old record as an earlier version.
      this.#autosave.markDirty();
      tasks.push(this.#autosave.flush());
    }
    await Promise.all(tasks);
  }

  /** Re-reads the current Project after asking to trust/load its Add-ons. */
  async reloadAddOns(): Promise<boolean> {
    if (!this.#lock.editing) {
      return false;
    }
    return this.#hydrateInPlace({ preserveSafe: false });
  }

  flush(): Promise<void> {
    return this.#autosave.flush();
  }

  /** Tracks tab visibility: flushes when hidden, catches up when shown. */
  setHidden(hidden: boolean): Promise<void> {
    this.#hidden = hidden;
    if (hidden) {
      return this.#autosave.flush();
    }
    if (this.#behind) {
      return this.followLatest();
    }
    return Promise.resolve();
  }

  dispose(): void {
    this.#unlisten?.();
    this.#autosave.dispose();
    this.#lock.dispose();
  }

  // ── Stamped Project-transition pipeline ──────────────────────────────────

  #captureStamp(): TransitionStamp {
    return {
      editor: this.editor.stamp(),
      id: this.#currentId.value,
      token: this.#transitionToken,
    };
  }

  #isStampCurrent(stamp: TransitionStamp): boolean {
    return (
      this.#transitionToken === stamp.token &&
      this.#currentId.value === stamp.id &&
      this.editor.isCurrent(stamp.editor)
    );
  }

  async #hydrateAddOns(project: DeepReadonly<Project>): Promise<Project> {
    // A NorthTalk signature that verifies needs no prompt (#1967).
    const untrusted = await addOnsToAsk(project.addOns ?? [], this.#trust);
    if (untrusted.length && (await this.#askToTrust(untrusted))) {
      this.#trust.trust(untrusted.map(ref => ref.hash!));
    }
    const loaded = await this.#loadAddOns(project);
    if (loaded.problems.length) {
      this.showNotice(
        loaded.problems
          .map(
            p =>
              `The Add-on ${p.id} didn't load: ${p.message}. Its Elements show as placeholders.`,
          )
          .join(' '),
      );
    }
    return loaded.project;
  }

  /**
   * Prepares `project` (assets + Add-on hydration) and checks that `stamp`
   * is still current. Returns `undefined` if another transition or edit
   * landed in the meantime.
   */
  async #prepareProject(
    project: DeepReadonly<Project>,
    stamp: TransitionStamp,
    options: { loadAssets?: boolean } = {},
  ): Promise<Project | undefined> {
    if (options.loadAssets !== false) {
      await this.loadAssets(project);
    }
    const hydrated = await this.#hydrateAddOns(project);
    if (!this.#isStampCurrent(stamp)) {
      return undefined;
    }
    return hydrated;
  }

  /**
   * Commits a prepared Project onto the desk and bumps the transition token
   * so any earlier in-flight transition is rejected.
   */
  #commitProject(
    project: DeepReadonly<Project>,
    options: {
      markSafe?: 'always' | 'never' | 'preserve';
      record?: ProjectRecord | undefined;
      updateRecord?: boolean;
    } = {},
  ): void {
    const wasSafe = this.editor.contentState === this.#safeContent;
    this.#transitionToken++;
    if (options.updateRecord) {
      this.#record.value = options.record;
    }
    this.editor.replaceProject(project);
    const markSafe = options.markSafe ?? 'always';
    if (markSafe === 'always' || (markSafe === 'preserve' && wasSafe)) {
      this.#safeContent = this.editor.contentState;
    }
    this.#view.onRedraw?.();
  }

  async #hydrateInPlace(options: { preserveSafe: boolean }): Promise<boolean> {
    const stamp = this.#captureStamp();
    const hydrated = await this.#prepareProject(this.editor.snapshot(), stamp, {
      loadAssets: false,
    });
    if (!hydrated) {
      return false;
    }
    this.#commitProject(hydrated, {
      markSafe: options.preserveSafe ? 'preserve' : 'never',
    });
    return true;
  }

  // ── Editing & autosave ───────────────────────────────────────────────────

  #applyEditing(editingNow: boolean): void {
    this.#editing.value = this.#lock.editing;
    this.#autosave.setEnabled(
      editingNow &&
        this.#lockBusy.value === 0 &&
        !!this.storage &&
        !this.#preview.value &&
        !this.#orphaned.value,
    );
    void this.refreshVersions();
  }

  async #save(): Promise<void> {
    if (!this.storage || this.#orphaned.value || this.#preview.value) {
      return;
    }
    const captured = this.editor.capture();
    const savingId = this.#currentId.value;
    if (!(await this.#lock.stillEditing())) {
      this.#lock.release();
      throw new StorageError('Another tab took over editing.', LOST_EDITORSHIP);
    }
    if (
      this.editor.generation !== captured.generation ||
      this.#currentId.value !== savingId
    ) {
      return;
    }
    const saved = await this.storage.saveProject(savingId, captured.project, {
      assets: this.images.forStorage(captured.project),
    });
    if (
      this.editor.generation === captured.generation &&
      this.#currentId.value === savingId
    ) {
      this.#record.value = saved;
    }
    this.#channel?.post({ type: 'saved', projectId: savingId, seq: saved.seq });
  }

  // ── Assets & disk handles ────────────────────────────────────────────────

  async loadAssets(project: DeepReadonly<Project>): Promise<void> {
    if (!this.storage) {
      return;
    }
    const assets = project.assets.filter(a => !this.images.bytes.has(a.hash));
    if (!assets.length) {
      return;
    }
    const bytes = await this.storage.assetBytes(assets.map(a => a.hash));
    for (const asset of assets) {
      const data = bytes.get(asset.hash);
      if (!data || this.images.bytes.has(asset.hash)) {
        continue;
      }
      try {
        const file = new File(
          [data as Uint8Array<ArrayBuffer>],
          asset.fileName,
        );
        const imported = isSoundAsset(asset)
          ? await importSound(file, this.#decodeSound)
          : await importImage(file, this.#decodeImage);
        this.images.add(imported);
      } catch {
        /* Invalid assets stay missing: images render as placeholders, and
           playing a missing sound is a Script error. */
      }
    }
  }

  /** Keeps a Project's file handle, in storage and for the desk. */
  async rememberDiskFile(
    id: string,
    handle: ProjectFileHandle,
    stamp: FileStamp,
  ): Promise<void> {
    this.#pendingDisk = { handle, id, stamp };
    if (id === this.#currentId.value) {
      this.#diskFile.value = { handle, stamp };
    }
    await this.storage?.setFileHandle(id, { handle, ...stamp }).catch(() => {});
  }

  /** Loads the file handle of the Project going on the desk, if any. */
  async loadDiskFile(id: string): Promise<void> {
    const stored = this.storage
      ? await this.storage.fileHandle(id).catch(() => undefined)
      : undefined;
    if (id !== this.#currentId.value) {
      return;
    }
    this.#diskFile.value =
      (stored ? asProjectHandle(stored) : undefined) ??
      (this.#pendingDisk?.id === id
        ? { handle: this.#pendingDisk.handle, stamp: this.#pendingDisk.stamp }
        : undefined);
  }

  /**
   * Builds the bytes of a portable Project file from the in-memory Project
   * and its asset bytes, for Export's download and for saving back to disk.
   */
  async buildProjectFile(): Promise<BuiltProjectFile> {
    this.editor.finishPendingEdit();
    const captured = this.editor.capture();
    const source = {
      generation: captured.generation,
      contentState: captured.contentState,
    };
    const project = projectForExport(captured.project);
    const id = this.#currentId.value;
    // Session bytes cover most assets; read only the rest from storage.
    const missing = [...new Set(project.assets.map(a => a.hash))].filter(
      hash => !this.images.bytes.has(hash),
    );
    const bytes =
      this.storage && missing.length
        ? await this.storage.assetBytes(missing)
        : new Map<string, Uint8Array>();
    for (const [hash, data] of this.images.bytes) {
      bytes.set(hash, data);
    }
    const file = await writeProjectFile(project, bytes, { allowMissing: true });
    return {
      file,
      id,
      missingNames: project.assets
        .filter(a => !bytes.has(a.hash))
        .map(a => a.name),
      project,
      source,
    };
  }

  /** Records that this exact revision now exists as a file outside storage. */
  async markFileSaved(built: BuiltProjectFile): Promise<void> {
    if (
      this.#currentId.value === built.id &&
      this.editor.generation === built.source.generation &&
      this.editor.contentState === built.source.contentState
    ) {
      this.#safeContent = built.source.contentState;
    }
    const currentRecord = this.#record.value;
    if (
      this.storage &&
      currentRecord &&
      !this.#orphaned.value &&
      this.#currentId.value === built.id &&
      this.editor.generation === built.source.generation &&
      this.editor.contentState === built.source.contentState
    ) {
      const now = Date.now();
      await this.storage
        .markExported(this.#currentId.value, now)
        .catch(() => {});
      this.#record.value = { ...currentRecord, exportedAt: now };
      this.#view.onExported?.();
    }
  }

  /** Writes the current Project to a file handle and keeps the handle. */
  async saveToDisk(
    handle: ProjectFileHandle,
    expected?: FileStamp,
  ): Promise<void> {
    try {
      await this.#autosave.flush();
      const built = await this.buildProjectFile();
      const stamp = await saveToHandle(handle, built.file, expected);
      await this.rememberDiskFile(built.id, handle, stamp);
      this.showNotice(
        `Saved ${built.project.name} to ${stamp.name} (${byteSize(built.file.length)}).${missingNote(built.missingNames)}`,
      );
      await this.markFileSaved(built);
    } catch (error) {
      this.showNotice(
        `Couldn't save to the file: ${error instanceof Error ? error.message : ''} (${fileErrorName(error)})`,
      );
    }
  }

  // ── Switching, creating, importing, renaming, deleting ───────────────────

  /** Puts a loaded Project on the desk and makes it the one being edited. */
  async #showLoaded(
    loaded: Omit<LoadedProject, 'project' | 'record'> & {
      project: DeepReadonly<Project>;
      record?: ProjectRecord;
    },
    id: string,
    stamp: TransitionStamp = this.#captureStamp(),
  ): Promise<boolean> {
    if (this.#switching || this.#restoring) {
      return false;
    }
    this.#switching = true;
    let busy = false;
    try {
      const hydrated = await this.#prepareProject(loaded.project, stamp);
      if (!hydrated) {
        this.showNotice(
          'Your current edits stay on the desk. Open the other Project from Projects when ready.',
        );
        return false;
      }
      const wasEditing = this.#lock.editing;
      this.#lockBusy.value++;
      busy = true;
      const editingNow = await this.#lock.acquire(id);
      if (!this.#isStampCurrent(stamp)) {
        if (this.#currentId.value === stamp.id) {
          if (wasEditing) {
            await this.#lock.acquire(stamp.id);
          } else {
            this.#lock.release();
          }
        }
        this.showNotice(
          'Your current edits stay on the desk. Open the other Project from Projects when ready.',
        );
        return false;
      }
      this.#preview.value = undefined;
      this.#orphaned.value = false;
      this.#currentId.value = id;
      this.#commitProject(hydrated, {
        markSafe: 'always',
        record: loaded.record,
        updateRecord: true,
      });
      this.#lockBusy.value--;
      busy = false;
      this.#editing.value = editingNow;
      this.#autosave.setEnabled(editingNow && !!this.storage);
      await this.loadDiskFile(id);
      await this.storage?.setLastProjectId(id).catch(() => {});
      if (loaded.migrated && editingNow) {
        // Keep the pre-migration record as an earlier version.
        this.#autosave.markDirty();
        await this.#autosave.flush();
      }
      await this.refreshList();
      await this.refreshVersions();
      this.#view.onProjectShown?.();
      return true;
    } finally {
      if (busy) {
        this.#lockBusy.value--;
      }
      this.#switching = false;
    }
  }

  /** Opens a stored Project, flushing the current one first. */
  async openProject(id: string): Promise<boolean> {
    if (!this.storage || id === this.#currentId.value) {
      return false;
    }
    this.editor.finishPendingEdit();
    await this.#autosave.flush();
    if (this.hasUnsafeChanges) {
      this.showNotice(
        "Couldn't save your latest work, so it stays on the desk. Export a copy first.",
      );
      return false;
    }
    const stamp = this.#captureStamp();
    let loaded: LoadedProject;
    try {
      loaded = await this.storage.loadProject(id);
    } catch (error) {
      this.showNotice(
        error instanceof Error ? error.message : "Couldn't open that Project.",
      );
      return false;
    }
    return this.#showLoaded(loaded, id, stamp);
  }

  /**
   * Starts a new Project as a copy of a Base Project (ADR 0161). Its sounds
   * are decoded before anything is saved, as an import's are.
   */
  async newProject(base: BaseProjectName): Promise<boolean> {
    let content: Awaited<ReturnType<typeof createFromBase>>;
    try {
      content = await this.#createBase(base, UNTITLED);
    } catch (error) {
      this.showNotice(
        `Couldn't start a ${base === 'music' ? 'Music' : 'Blank'} Project: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
    const { project } = content;
    // A Base Project ships with Folio, so the Add-ons it brings are trusted,
    // for this visit only, as signed ones are: a later Folio may drop one.
    this.#trust.vouch(
      (project.addOns ?? []).flatMap(ref => (ref.hash ? [ref.hash] : [])),
    );
    const accepted = [];
    for (const asset of project.assets) {
      const data = content.assets.get(asset.hash);
      if (!data) {
        continue;
      }
      const file = new File([data as Uint8Array<ArrayBuffer>], asset.fileName);
      accepted.push(
        isSoundAsset(asset)
          ? await importSound(file, this.#decodeSound)
          : await importImage(file, this.#decodeImage),
      );
    }
    this.editor.finishPendingEdit();
    await this.#autosave.flush();
    if (this.hasUnsafeChanges) {
      this.showNotice(
        "Couldn't save your latest work, so it stays on the desk. Export a copy first.",
      );
      return false;
    }
    for (const imported of accepted) {
      this.images.add(imported);
    }
    if (!this.storage) {
      return this.#showLoaded(
        { project, migrated: false },
        `unsaved-${crypto.randomUUID()}`,
      );
    }
    const assets = new Map(
      accepted.map(imported => [
        imported.asset.hash,
        storageAsset(imported.bytes, imported.asset.mediaType),
      ]),
    );
    const created = await this.storage.saveProject(undefined, project, {
      assets,
    });
    this.#channel?.post({ type: 'list-changed' });
    return this.#showLoaded(
      { project, migrated: false, record: created },
      created.id,
    );
  }

  /**
   * Fully validate before saving under a fresh ID; never overwrite a
   * Project. A file opened with a handle keeps it so Save can write back to
   * it — and a refused file never gets a handle kept.
   */
  async importProject(
    file: File,
    handle?: ProjectFileHandle,
    opened?: string,
  ): Promise<string | undefined> {
    try {
      const loaded = await readProjectFile(
        new Uint8Array(await file.arrayBuffer()),
      );
      if (!loaded.project.pages.length) {
        throw new Error('The Project is damaged: it has no Pages.');
      }
      const messages = loaded.missingAssets.map(a =>
        isSoundAsset(a)
          ? `Missing sound: ${a.name}. Scripts that play it will report an error; add the file again with Add sound… in Info.`
          : `Missing image: ${a.name}. Use Replace on the Page or in Info.`,
      );
      const accepted = [];
      for (const asset of loaded.project.assets) {
        const data = loaded.assets.get(asset.hash);
        if (!data) {
          continue;
        }
        try {
          const assetFile = new File(
            [data as Uint8Array<ArrayBuffer>],
            asset.fileName,
          );
          const imported = isSoundAsset(asset)
            ? await importSound(assetFile, this.#decodeSound)
            : await importImage(assetFile, this.#decodeImage);
          asset.mediaType = imported.asset.mediaType;
          accepted.push(imported);
          messages.push(...imported.warnings);
        } catch (error) {
          loaded.assets.delete(asset.hash);
          messages.push(
            isSoundAsset(asset)
              ? `${asset.name}: ${String(error)} Scripts that play it will report an error.`
              : `${asset.name}: ${String(error)} Use Replace on the Page or in Info.`,
          );
        }
      }
      this.editor.finishPendingEdit();
      await this.#autosave.flush();
      if (this.hasUnsafeChanges) {
        throw new Error(
          "Couldn't save your latest work, so it stays on the desk. Export a copy first.",
        );
      }
      // Stage bytes separately until the new Project's transaction succeeds.
      const assets = new Map(
        accepted.map(imported => [
          imported.asset.hash,
          storageAsset(imported.bytes, imported.asset.mediaType),
        ]),
      );
      const previous = this.#captureStamp();
      const created = this.storage
        ? await this.storage.saveProject(undefined, loaded.project, { assets })
        : undefined;
      const importedId = created?.id ?? `unsaved-${crypto.randomUUID()}`;
      if (handle) {
        await this.rememberDiskFile(importedId, handle, stampOfFile(file));
      }
      if (!this.#isStampCurrent(previous)) {
        this.#channel?.post({ type: 'list-changed' });
        await this.refreshList();
        this.showNotice(
          'The imported Project is in Projects. Your current edits stay on the desk.',
        );
        return created?.id;
      }
      for (const imported of accepted) {
        this.images.add(imported);
      }
      await this.#showLoaded(
        { project: loaded.project, migrated: false, record: created },
        importedId,
      );
      this.#channel?.post({ type: 'list-changed' });
      if (opened) {
        messages.unshift(opened);
      }
      if (messages.length) {
        this.showNotice(messages.join(' '));
      }
      return created?.id;
    } catch (error) {
      this.showNotice(`Couldn't import: ${String(error)}`);
      return undefined;
    }
  }

  async importFiles(
    entries: { file: File; handle?: ProjectFileHandle }[],
  ): Promise<void> {
    if (this.#importing) {
      return;
    }
    this.#importing = true;
    try {
      for (const { file, handle } of entries) {
        await this.importProject(file, handle);
      }
    } finally {
      this.#importing = false;
    }
  }

  async openExampleFile(slug: string): Promise<void> {
    const example = EXAMPLE_PROJECTS.find(e => e.slug === slug);
    if (!example) {
      this.showNotice(`There's no Example Project called “${slug}”.`);
      return;
    }
    await this.openSource({
      source: `example:${slug}`,
      name: `“${example.name}”`,
      fileName: `${slug}.folio`,
      load: () => fetchExampleFile(slug),
    });
  }

  openUrlFile(url: string): Promise<void> {
    return this.openSource({
      source: `url:${url}`,
      name: `the Project at ${url}`,
      fileName: fileNameOf(url),
      load: () => fetchProjectFile(url),
    });
  }

  async openSharedLink(payload: string): Promise<void> {
    await this.openSource({
      source: `link:${await sha256Hex(new TextEncoder().encode(payload))}`,
      name: 'the shared Project',
      fileName: 'shared.folio',
      load: async () =>
        writeProjectFile(await readSharedLink(payload), new Map()),
    });
  }

  /**
   * Opens a Project from a URL (ADR 0141). When an earlier visit made a copy
   * that still exists, `copyPrompt` offers it or a fresh one (#1679);
   * otherwise a fresh copy opens straight away.
   */
  async openSource(from: CopySource): Promise<void> {
    const existing = await this.storage
      ?.copyOf(from.source)
      .catch(() => undefined);
    if (!existing) {
      await this.#openFreshCopy(from);
      return;
    }
    this.#copyPrompt.value = { name: from.name };
    this.#copyChoice = {
      fresh: () => this.#openFreshCopy(from),
      mine: async () => {
        await this.openProject(existing);
      },
    };
  }

  chooseCopy(choice: 'fresh' | 'mine'): Promise<void> {
    this.#copyPrompt.value = undefined;
    const chosen = this.#copyChoice?.[choice];
    this.#copyChoice = undefined;
    return chosen ? chosen() : Promise.resolve();
  }

  async #openFreshCopy(from: CopySource): Promise<void> {
    let bytes: Uint8Array;
    try {
      bytes = await from.load();
    } catch (error) {
      this.showNotice(
        `Couldn't open ${from.name}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    const id = await this.importProject(
      new File([bytes as Uint8Array<ArrayBuffer>], from.fileName),
      undefined,
      `Opened a fresh copy of ${from.name}. Choose Browse in Tools to try it, then make it your own.`,
    );
    if (id) {
      await this.storage?.setCopyOf(from.source, id).catch(() => {});
    }
  }

  async renameProject(id: string, title: string): Promise<void> {
    const name = title.trim();
    if (!name) {
      this.showNotice('A Project needs a name.');
      return;
    }
    try {
      if (id === this.#currentId.value) {
        const edit = this.editor.startEdit();
        edit.change(({ tree }) => tree.setProjectName(name));
        edit.finish();
        this.#view.onRedraw?.();
        await this.#autosave.flush();
      } else if (this.storage) {
        await this.storage.renameProject(id, name);
        this.#channel?.post({ type: 'list-changed' });
      }
    } catch (error) {
      this.showNotice(
        error instanceof Error
          ? error.message
          : "Couldn't rename that Project.",
      );
    }
    await this.refreshList();
  }

  async deleteProject(id: string): Promise<void> {
    if (!this.storage) {
      return;
    }
    await this.storage.deleteProject(id);
    this.#channel?.post({ type: 'deleted', projectId: id });
    this.#channel?.post({ type: 'list-changed' });
    if (id !== this.#currentId.value) {
      await this.refreshList();
      return;
    }
    const records = await this.storage.listProjects();
    const [next] = records;
    if (next) {
      const loaded = await this.storage.loadProject(next.id);
      await this.#showLoaded(loaded, next.id);
    } else {
      await this.newProject('blank');
    }
  }

  async duplicateProject(id: string): Promise<void> {
    if (!this.storage) {
      return;
    }
    await this.storage.duplicateProject(id);
    this.#channel?.post({ type: 'list-changed' });
    await this.refreshList();
  }

  async keepAsNew(): Promise<void> {
    if (!this.storage) {
      return;
    }
    const carried = this.#diskFile.value;
    const captured = this.editor.capture();
    const created = await this.storage.saveProject(
      undefined,
      captured.project,
      {
        assets: this.images.forStorage(captured.project),
      },
    );
    this.#channel?.post({ type: 'list-changed' });
    if (!this.editor.isCurrent(captured)) {
      await this.refreshList();
      this.showNotice(
        'The copy is in Projects. Your current edits stay on the desk.',
      );
      return;
    }
    await this.#showLoaded(
      { project: captured.project, migrated: false, record: created },
      created.id,
    );
    if (carried) {
      await this.rememberDiskFile(created.id, carried.handle, carried.stamp);
    }
  }

  async freeSpace(): Promise<void> {
    await this.storage
      ?.freeSpace()
      .catch(error => this.showNotice(String(error)));
    await this.#autosave.flush();
  }

  // ── Lists & versions ─────────────────────────────────────────────────────

  async refreshList(force = false): Promise<void> {
    if (!this.storage || (!force && this.#view.isListVisible?.() === false)) {
      return;
    }
    this.#records.value = await this.storage.listProjects().catch(() => []);
  }

  async refreshVersions(force = false): Promise<void> {
    if (
      !this.storage ||
      this.#orphaned.value ||
      (!force && this.#view.isVersionsVisible?.() === false)
    ) {
      return;
    }
    this.#versions.value = await this.storage
      .listVersions(this.#currentId.value)
      .catch(() => []);
  }

  async previewVersion(seq: number, savedAt: number): Promise<boolean> {
    if (!this.storage) {
      return false;
    }
    this.editor.finishPendingEdit();
    const stamp = this.#captureStamp();
    await this.#autosave.flush();
    if (this.#autosave.dirty && !this.#preview.value) {
      this.showNotice(
        "Couldn't save your latest work, so it stays on the desk. Export a copy first.",
      );
      return false;
    }
    let loaded: LoadedProject;
    try {
      loaded = await this.storage.loadVersion(stamp.id, seq);
    } catch (error) {
      this.showNotice(
        error instanceof Error ? error.message : "Couldn't open that version.",
      );
      return false;
    }
    const hydrated = await this.#prepareProject(loaded.project, stamp);
    if (!hydrated) {
      this.showNotice(
        'Your current edits stay on the desk. Open the earlier version again when ready.',
      );
      return false;
    }
    this.#preview.value = {
      seq,
      savedAt,
      latest: this.#preview.value?.latest ?? this.editor.snapshot(),
    };
    this.#autosave.setEnabled(false);
    this.#commitProject(hydrated, { markSafe: 'never' });
    await this.refreshVersions();
    return true;
  }

  exitPreview(project?: DeepReadonly<Project>): void {
    if (this.#restoring) {
      return;
    }
    const target = project ?? this.#preview.value?.latest;
    if (!target) {
      return;
    }
    this.#preview.value = undefined;
    this.#commitProject(target, { markSafe: 'never' });
    this.#autosave.setEnabled(
      this.#lock.editing && !!this.storage && !this.#orphaned.value,
    );
    void this.refreshVersions();
  }

  async restoreVersion(): Promise<boolean> {
    const currentPreview = this.#preview.value;
    if (
      !this.storage ||
      !currentPreview ||
      !this.#lock.editing ||
      this.#restoring
    ) {
      return false;
    }
    const stamp = this.#captureStamp();
    if (!(await this.#lock.stillEditing())) {
      this.#lock.release();
      return false;
    }
    // Prepare and hydrate before writing so a cancelled or superseded preview
    // can never leave storage ahead of the desk or skip the saved broadcast.
    const loaded = await this.storage.loadVersion(stamp.id, currentPreview.seq);
    const hydrated = await this.#prepareProject(loaded.project, stamp);
    if (
      !hydrated ||
      this.#preview.value?.seq !== currentPreview.seq ||
      !this.#lock.editing
    ) {
      return false;
    }
    this.#restoring = true;
    try {
      const restored = await this.storage.restoreVersion(
        stamp.id,
        currentPreview.seq,
      );
      this.#record.value = restored.record;
      this.#channel?.post({
        type: 'saved',
        projectId: stamp.id,
        seq: restored.record.seq,
      });
      this.#preview.value = undefined;
      this.#commitProject(hydrated, { markSafe: 'always' });
      this.#autosave.setEnabled(
        this.#lock.editing && !!this.storage && !this.#orphaned.value,
      );
    } finally {
      this.#restoring = false;
    }
    await this.refreshVersions();
    await this.refreshList();
    return true;
  }

  // ── Multi-tab takeover & following ───────────────────────────────────────

  /**
   * Takes over editing from another tab and loads its flushed latest save
   * through the stamped transition pipeline.
   */
  async takeOver(): Promise<boolean> {
    if (this.hasUnsafeChanges) {
      this.showNotice(
        "Couldn't save your latest work, so it stays on the desk. Export a copy first.",
      );
      return false;
    }
    const targetId = this.#currentId.value;
    this.#lockBusy.value++;
    try {
      const took = await this.#lock.takeOver();
      if (!took || !this.storage || this.#currentId.value !== targetId) {
        return false;
      }
      const stamp = this.#captureStamp();
      const loaded = await this.storage
        .loadProject(targetId)
        .catch(() => undefined);
      if (loaded) {
        const hydrated = await this.#prepareProject(loaded.project, stamp);
        if (
          !hydrated ||
          this.#preview.value ||
          this.#orphaned.value ||
          this.hasUnsafeChanges
        ) {
          return false;
        }
        this.#commitProject(hydrated, {
          markSafe: 'always',
          record: loaded.record,
          updateRecord: true,
        });
      } else if (!this.#isStampCurrent(stamp)) {
        return false;
      }
      return true;
    } finally {
      this.#lockBusy.value--;
      this.#applyEditing(this.#lock.editing);
    }
  }

  #onChannelMessage(message: ProjectMessage): void {
    if (message.type === 'list-changed') {
      void this.refreshList();
      return;
    }
    if (message.projectId !== this.#currentId.value) {
      return;
    }
    if (message.type === 'deleted') {
      this.#orphaned.value = true;
      this.#autosave.setEnabled(false);
      void this.refreshList();
      return;
    }
    // Unsaved work in this tab is never replaced; it keeps its banner.
    if (message.type === 'saved') {
      void this.followLatest();
    }
  }

  /**
   * A read-only tab follows the editing tab's saves: one load at a time,
   * none while hidden, and every load is stamped so a Project switch,
   * takeover, preview or orphan never gets overwritten by a stale load.
   */
  async followLatest(): Promise<void> {
    this.#behind = true;
    if (this.#following || this.#hidden) {
      return;
    }
    this.#following = true;
    try {
      while (this.#behind) {
        this.#behind = false;
        // Unsaved work in this tab is never replaced; it keeps its banner.
        if (
          this.#lock.editing ||
          this.#preview.value ||
          this.#autosave.dirty ||
          this.#orphaned.value ||
          !this.storage
        ) {
          break;
        }
        const stamp = this.#captureStamp();
        try {
          const loaded = await this.storage.loadProject(stamp.id);
          const hydrated = await this.#prepareProject(loaded.project, stamp);
          if (
            !hydrated ||
            this.#lock.editing ||
            this.#preview.value ||
            this.#autosave.dirty ||
            this.#orphaned.value
          ) {
            break;
          }
          this.#commitProject(hydrated, {
            markSafe: 'always',
            record: loaded.record,
            updateRecord: true,
          });
          await this.refreshVersions();
        } catch {
          /* Ignore transient read failures while following another tab. */
        }
      }
    } finally {
      this.#following = false;
    }
  }
}
