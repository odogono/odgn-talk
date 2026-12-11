import type { DeepReadonly } from './readonly';
import { findElement } from './tree/rules';
// The Errors window: Script problems from the last Play Session, kept after
// it ends, each linking to its authored Script and line. A sound the
// Project lacks but Music brings offers a quick fix copying it in (ADR 0161).
import { signal, type Signal } from '@preact/signals';
import { render } from 'preact';
import { byId } from './dom';
import { type Page, type Project } from './model';
import { ownerById, scriptPage, type ScriptOwner } from './script-manifest';
import { musicSoundIn } from './sounds';
import { bringWindowForward } from './windows';
import { type StackShell } from './stack';
import type { SourceTarget } from './play';

export type ScriptProblem = {
  line?: number;
  message: string;
  owner: ScriptOwner;
  target?: SourceTarget;
};

/** Where an owner was when its problem was reported, to find it after undo. */
type Location = { name: string; page?: string };

/** A problem as listed, labelled when it was reported. */
type ReportedProblem = ScriptProblem & {
  key: number;
  label: string;
  /** Set once opening it found its owner gone from the Project. */
  vanished: boolean;
  where: Location;
};

const isProject = (owner: ScriptOwner): owner is DeepReadonly<Project> =>
  'pages' in owner;
const isPage = (owner: ScriptOwner): owner is DeepReadonly<Page> =>
  'elements' in owner;

/** What the panel needs to offer a missing Music sound's quick fix. */
type SoundFix = {
  add: (key: string) => void;
  /** Whether the Project has a sound by this name. */
  has: (key: string) => boolean;
  /** Bumped when the Project or its read-only state changes. */
  project: Signal<number>;
  readOnly: () => boolean;
};

const ErrorsPanel = ({
  fix,
  pauseOnErrors,
  problems,
  onClear,
  onOpen,
  onPauseOnErrors,
  onRecoveryPause,
  recoveryPause,
}: {
  fix: SoundFix;
  onClear: () => void;
  onOpen: (problem: ReportedProblem) => void;
  onPauseOnErrors: (on: boolean) => void;
  onRecoveryPause: (on: boolean) => void;
  pauseOnErrors: Signal<boolean>;
  problems: Signal<readonly ReportedProblem[]>;
  recoveryPause: Signal<boolean>;
}) => {
  const list = problems.value;
  void fix.project.value;
  return (
    <>
      <label
        className="pause-option"
        id="pause-on-errors"
        title="While browsing, stop a Run at the statement raising an error no try catches"
      >
        <input
          checked={pauseOnErrors.value}
          onChange={event => onPauseOnErrors(event.currentTarget.checked)}
          type="checkbox"
        />
        Pause on errors
      </label>
      <label
        className="pause-option"
        id="recovery-pause"
        title="While browsing, stop a Run an error would end while Recovery Offers remain, to choose one or unwind"
      >
        <input
          checked={recoveryPause.value}
          onChange={event => onRecoveryPause(event.currentTarget.checked)}
          type="checkbox"
        />
        Pause to choose recovery
      </label>
      <p className="muted" hidden={list.length > 0} id="errors-empty">
        No errors. Script errors from browsing or presenting appear here.
      </p>
      <ol id="error-list">
        {list.map(problem => {
          const sound = musicSoundIn(problem.message);
          return (
            <li key={problem.key}>
              <button
                disabled={problem.vanished}
                onClick={() => onOpen(problem)}
                title={
                  problem.vanished
                    ? 'This is no longer in the Project'
                    : 'Open this source'
                }
                type="button"
              >
                <span className="where">{problem.label}</span>
                <span>{problem.message}</span>
              </button>
              {sound !== undefined && !fix.has(sound) ? (
                <button
                  className="error-fix"
                  data-add-music-sound-fix={sound}
                  disabled={fix.readOnly()}
                  onClick={() => fix.add(sound)}
                  type="button"
                >
                  Add “{sound}” from Music
                </button>
              ) : undefined}
            </li>
          );
        })}
      </ol>
      <button id="clear-errors" onClick={onClear} type="button">
        Clear
      </button>
    </>
  );
};

export class ErrorsWindow {
  readonly #window = byId('errors-window');
  readonly #problems = signal<readonly ReportedProblem[]>([]);
  /** Whether an uncaught error stops its Run while browsing; off at first. */
  readonly pauseOnErrors = signal(false);
  /**
   * Whether an error that would end a Run while Recovery Offers remain stops
   * it in a Recovery Pause while browsing (ADR 0196); on at first.
   */
  readonly recoveryPause = signal(true);
  /** Bumped on each redraw, so quick fixes follow the Project. */
  readonly #projectVersion = signal(0);
  #nextKey = 0;

  constructor(readonly shell: StackShell) {
    byId('close-errors').addEventListener('click', () => {
      this.#window.hidden = true;
    });
    shell.onRedraw(() => {
      this.#projectVersion.value++;
    });
    const fix: SoundFix = {
      add: key => {
        void shell.addMusicSound(key).then(() => {
          this.#projectVersion.value++;
        });
      },
      has: key => shell.editor.project.assets.some(a => a.name === key),
      project: this.#projectVersion,
      readOnly: () => shell.readOnly,
    };
    render(
      <ErrorsPanel
        fix={fix}
        onClear={() => this.clear()}
        onOpen={problem => this.#open(problem)}
        onPauseOnErrors={on => {
          this.pauseOnErrors.value = on;
        }}
        onRecoveryPause={on => {
          this.recoveryPause.value = on;
        }}
        pauseOnErrors={this.pauseOnErrors}
        problems={this.#problems}
        recoveryPause={this.recoveryPause}
      />,
      byId('errors-panel'),
    );
  }

  get count(): number {
    return this.#problems.value.length;
  }

  clear(): void {
    this.#problems.value = [];
  }

  /** Adds problems, showing the window when it was empty. */
  add(problems: readonly ScriptProblem[]): void {
    if (!problems.length) {
      return;
    }
    if (!this.count || this.#window.hidden) {
      this.#window.hidden = false;
      bringWindowForward(this.#window);
    }
    const project = this.shell.editor.project;
    this.#problems.value = [
      ...this.#problems.value,
      ...problems.map(problem => {
        if (problem.target?.kind === 'library') {
          const library = problem.target.library;
          return {
            ...problem,
            key: this.#nextKey++,
            label: `Library “${library.name}”${problem.line === undefined ? '' : `, line ${problem.line}`}`,
            vanished: false,
            where: { name: library.name },
          };
        }
        const page = scriptPage(project, problem.owner);
        const where: Location = {
          name: problem.owner.name,
          page:
            isProject(problem.owner) || isPage(problem.owner)
              ? undefined
              : page?.name,
        };
        const label = [
          isProject(problem.owner)
            ? 'Project'
            : where.page
              ? `${where.page} › ${where.name}`
              : where.name,
          problem.line === undefined ? undefined : `line ${problem.line}`,
        ]
          .filter(Boolean)
          .join(', ');
        return {
          ...problem,
          key: this.#nextKey++,
          label,
          vanished: false,
          where,
        };
      }),
    ];
  }

  /** Opens the problem's Script, or disables it once its owner has gone. */
  #open(problem: ReportedProblem): void {
    if (problem.target?.kind === 'library') {
      const id = problem.target.library.id;
      if (
        id !== undefined &&
        this.shell.editor.project.libraries.some(library => library.id === id)
      ) {
        this.shell.openLibrary(id, problem.line);
        return;
      }
      this.#problems.value = this.#problems.value.map(p =>
        p.key === problem.key ? { ...p, vanished: true } : p,
      );
      return;
    }
    const owner = this.#find(problem.owner, problem.where);
    if (owner) {
      this.shell.openScript(owner, problem.line);
      return;
    }
    this.#problems.value = this.#problems.value.map(p =>
      p.key === problem.key ? { ...p, vanished: true } : p,
    );
  }

  /** The owner itself, or the authored owner now at its name and Page. */
  #find(owner: ScriptOwner, where: Location): ScriptOwner | undefined {
    const project = this.shell.editor.project;
    if (isProject(owner)) {
      return project;
    }
    if (owner.id !== undefined) {
      return ownerById(project, owner.id);
    }
    if (scriptPage(project, owner)) {
      return owner;
    }
    if (isPage(owner)) {
      return project.pages.find(p => p.name === where.name);
    }
    return findElement(
      project.pages.find(p => p.name === where.page)?.elements ?? [],
      where.name,
    );
  }
}
