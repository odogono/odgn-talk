import type { Command, SignalReply } from './runtime.worker';

type Versions = { current: string | null; previous?: string };

export const readVersions = (stored: string | null): Versions => {
  if (stored) {
    const value = JSON.parse(stored);
    if (
      (value?.current === null || typeof value?.current === 'string') &&
      (value.previous === undefined || typeof value.previous === 'string')
    ) {
      return value;
    }
    throw new Error('Invalid beacon versions');
  }
  return { current: null };
};

export const replaceSignal = (
  versions: Versions,
  source: string | null,
): Versions =>
  versions.current === source
    ? versions
    : {
        current: source,
        previous:
          versions.current ??
          (versions.previous === source ? undefined : versions.previous),
      };

const element = (id: string) => document.getElementById(id)!;
const button = (id: string) => element(id) as HTMLButtonElement;

// `key` is the storage entry for saved signals, absent when storage is
// unavailable or must not be written (storage.ts).
export const showBeacon = (
  original: string,
  workerUrl: string,
  key: string | undefined,
  preview?: string,
) => {
  const spark = element('spark');
  const state = element('beaconState');
  const note = element('beaconNote');
  const pause = button('pauseBeacon');
  const apply = button('applySignal');
  const previous = button('previousSignal');
  const reset = button('originalSignal');
  const previewing = preview !== undefined;
  let timer = 0;
  let worker: Worker | undefined;
  let versions: Versions = { current: null };
  let saved: string | null = null;
  let watchdog = 0;
  const stopWorker = () => {
    clearTimeout(watchdog);
    worker?.terminate();
    worker = undefined;
  };
  const stop = () => {
    clearTimeout(timer);
    stopWorker();
  };
  const evaluate = (
    source: string,
    success: (
      signal: Extract<SignalReply, { kind: 'signal' }>['signal'],
    ) => void,
    failure: (message: string) => void,
  ) => {
    const finish = (data: SignalReply) => {
      stopWorker();
      if (data.kind === 'error') {
        failure(data.message);
      } else {
        success(data.signal);
      }
    };
    const unavailable = () =>
      finish({
        kind: 'error',
        message:
          'The signal could not run. Try a shorter Script or restore the original.',
      });
    try {
      const session = new Worker(workerUrl, { type: 'module' });
      worker = session;
      watchdog = window.setTimeout(unavailable, 8000);
      session.onerror = () => {
        if (worker === session) {
          unavailable();
        }
      };
      session.onmessage = ({ data }: MessageEvent<SignalReply>) => {
        if (worker === session) {
          finish(data);
        }
      };
      session.postMessage({ kind: 'signal', source } satisfies Command);
    } catch {
      unavailable();
    }
  };
  const save = (next: Versions) => {
    try {
      if (!key) {
        throw new Error('Storage unavailable');
      }
      if (localStorage.getItem(key) !== saved) {
        note.textContent =
          'The signal changed in another tab. Reload before saving.';
        return;
      }
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      note.textContent =
        'Could not save to this browser. Your map is unchanged.';
      return;
    }
    if (previewing) {
      location.replace('#map');
    } else {
      start();
    }
  };

  const start = () => {
    stop();
    spark.hidden = true;
    pause.hidden = true;
    apply.disabled = true;
    element('townIntro').hidden = previewing;
    element('previewIntro').hidden = !previewing;
    element('previewActions').hidden = !previewing;
    element('restoreActions').hidden = previewing;
    note.textContent = '';
    saved = null;
    let canApply = true;
    try {
      if (!key) {
        throw new Error('Storage unavailable');
      }
      saved = localStorage.getItem(key);
      versions = readVersions(saved);
    } catch {
      canApply = false;
      versions = { current: null };
      note.textContent = previewing
        ? 'Saved signal unavailable. Preview only.'
        : 'Saved signal unavailable. Using the original.';
    }
    previous.hidden = versions.previous === undefined;
    // A malformed entry can still be replaced explicitly with the original.
    reset.hidden = versions.current === null && (canApply || saved === null);
    const name = previewing
      ? 'Preview'
      : versions.current === null
        ? 'Original'
        : 'Your signal';
    state.textContent = name + ' · Preparing…';
    const fail = (message: string) => {
      previous.disabled = reset.disabled = false;
      if (!previewing) {
        // Restoring the original must not promote a failed Script to backup.
        versions = { current: null, previous: versions.previous };
      }
      state.textContent = name + ' · Stopped';
      note.textContent = message;
    };
    previous.disabled = reset.disabled = true;
    evaluate(
      preview ?? versions.current ?? original,
      signal => {
        previous.disabled = reset.disabled = false;
        const { frames, duration } = signal;
        let index = 0;
        let paused = matchMedia('(prefers-reduced-motion: reduce)').matches;
        let due = 0;
        let remaining: number | undefined;
        const draw = () => {
          clearTimeout(timer);
          const frame = frames[index]!;
          const next = frames[index + 1];
          spark.hidden = !frame.visible;
          spark.style.setProperty('--glow', frame.fill);
          state.textContent =
            name +
            (frame.visible ? ' · Light on · ' + frame.fill : ' · Light off');
          pause.hidden = !next && frame.visible;
          pause.textContent = paused ? 'Play' : 'Pause';
          if (!paused && !pause.hidden) {
            const delay = remaining ?? (next?.at ?? duration + 2000) - frame.at;
            due = performance.now() + delay;
            timer = window.setTimeout(() => {
              remaining = undefined;
              index = next ? index + 1 : 0;
              draw();
            }, delay);
          }
        };
        pause.onclick = () => {
          if (!paused) {
            remaining = Math.max(0, due - performance.now());
          }
          paused = !paused;
          draw();
        };
        draw();
        if (preview !== undefined && canApply) {
          apply.disabled = false;
          apply.onclick = () => {
            const current = versions.current;
            if (current === null || current === preview) {
              save(replaceSignal(versions, preview));
              return;
            }
            // A saved Script can fail under a newer runtime. Only promote
            // it to backup after checking it in a separate worker.
            apply.disabled = true;
            note.textContent = 'Checking the previous signal…';
            const commit = (history: Versions) => {
              apply.disabled = false;
              save(replaceSignal(history, preview));
            };
            evaluate(
              current,
              () => commit(versions),
              () => commit({ current: null, previous: versions.previous }),
            );
          };
        }
      },
      fail,
    );
  };
  previous.onclick = () => {
    if (versions.previous !== undefined) {
      save(replaceSignal(versions, versions.previous));
    }
  };
  reset.onclick = () => save(replaceSignal(versions, null));
  start();
  return stop;
};
