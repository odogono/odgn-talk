import type { Command, SignalReply } from './runtime.worker';

const key = 'workshop-prototype:map:beacon';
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

export const showBeacon = (original: string, preview?: string) => {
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
  const stop = () => {
    clearTimeout(timer);
    worker?.terminate();
    worker = undefined;
  };
  const save = (next: Versions) => {
    try {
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
      stop();
      if (!previewing) {
        // Restoring the original must not promote a failed Script to backup.
        versions = { current: null, previous: versions.previous };
      }
      state.textContent = name + ' · Stopped';
      note.textContent = message;
    };
    const unavailable = () =>
      fail(
        'The signal could not run. Try a shorter Script or restore the original.',
      );
    try {
      const session = new Worker('/workshop/runtime.worker.js', {
        type: 'module',
      });
      worker = session;
      timer = window.setTimeout(unavailable, 8000);
      session.onerror = () => {
        if (worker === session) {
          unavailable();
        }
      };
      session.onmessage = ({ data }: MessageEvent<SignalReply>) => {
        if (worker !== session) {
          return;
        }
        if (data.kind === 'error') {
          fail(data.message);
          return;
        }
        stop();
        const { frames, duration } = data.signal;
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
          apply.onclick = () => save(replaceSignal(versions, preview));
        }
      };
      session.postMessage({
        kind: 'signal',
        source: preview ?? versions.current ?? original,
      } satisfies Command);
    } catch {
      unavailable();
    }
  };
  previous.onclick = () => {
    if (versions.previous !== undefined) {
      save({ current: versions.previous });
    }
  };
  reset.onclick = () => save(replaceSignal(versions, null));
  start();
  return stop;
};
