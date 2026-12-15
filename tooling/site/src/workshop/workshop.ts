import { history, historyKeymap, defaultKeymap } from '@codemirror/commands';
import { EditorState, StateEffect, StateField } from '@codemirror/state';
import { EditorView, Decoration, keymap, lineNumbers } from '@codemirror/view';
import { northtalk } from '@northtalk/editor';
import { showBeacon } from './beacon';
import type { Lesson } from './lessons';
import { registerOffline } from './offline';
import { createStore, draftName, draftsText } from './storage';
import type { Command, Frame, Reply, Scripts } from './runtime.worker';

const byId = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const lessons: Lesson[] = JSON.parse(byId('work').dataset.lessons!);
const button = (id: string) => byId<HTMLButtonElement>(id);
const watch = byId<HTMLDetailsElement>('watch');
const prediction = byId<HTMLInputElement>('prediction');
const dialog = byId<HTMLDialogElement>('dialog');
// The runtime worker this page was built with (tools/sync.ts).
const workerUrl = document.body.dataset.worker!;
const store = createStore(
  (() => {
    try {
      return localStorage;
    } catch {
      return undefined;
    }
  })(),
);
const read = store.read;
const storageHelp: Record<typeof store.status, string> = {
  ready: 'Start anywhere. Your drafts stay in this browser.',
  partial:
    'Some drafts from the earlier Workshop could not be moved. They still open here. Download drafts keeps a copy.',
  newer:
    'A newer Workshop saved your drafts in this browser. Reload the page to keep saving changes.',
  unavailable:
    'This browser is not keeping drafts, so they last until you close the page. Download drafts keeps a copy.',
};
// Keep edits across a trip to the map even when storage is blocked or full.
const save = (key: string, value: string) => {
  if (!store.write(key, value) && key.startsWith('draft:')) {
    const note = byId('storageNote');
    note.textContent =
      store.status === 'newer'
        ? 'A newer Workshop is open in this browser, so this draft is not saved. Reload to keep saving.'
        : 'This browser is not saving drafts. Download drafts from Lessons to keep a copy.';
    note.hidden = false;
  }
};
const update = byId('update');
void registerOffline((message, apply) => {
  update.querySelector('span')!.textContent =
    message +
    (store.status === 'ready' || store.status === 'partial'
      ? ' Your drafts are saved.'
      : ' Download your drafts from Lessons first.');
  update.querySelector('button')!.onclick = apply;
  update.hidden = false;
});
const theme = button('theme');
const setTheme = (dark: boolean) => {
  document.documentElement.classList.toggle('dark', dark);
  theme.setAttribute(
    'aria-label',
    dark ? 'Switch to light mode' : 'Switch to dark mode',
  );
  theme.innerHTML = dark
    ? '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 1v4m0 14v4M1 12h4m14 0h4M4 4l3 3m10 10 3 3M4 20l3-3M17 7l3-3"/></svg>'
    : '<svg viewBox="0 0 24 24"><path d="M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z"/></svg>';
};
setTheme(read('theme') === 'dark');
theme.onclick = () => {
  const dark = !document.documentElement.classList.contains('dark');
  setTheme(dark);
  save('theme', dark ? 'dark' : 'light');
};

const catalogue = (title: string, description: string) => {
  button('download').hidden = true;
  byId('dialogTitle').textContent = title;
  byId('description').textContent = description;
  dialog.showModal();
};
button('contents').onclick = () => {
  catalogue('The Lighthouse', storageHelp[store.status]);
  button('download').hidden = false;
};
button('railway').onclick = () =>
  catalogue(
    'Railway Station',
    'A future stop for clocks and timetables. Try the lighthouse keeper’s timing experiment in Make it flash.',
  );
button('harbour').onclick = () =>
  catalogue(
    'The Harbour',
    'In A ship approaches, the fishing boat sends a message to the lighthouse. Try asking the keeper for a signal.',
  );
button('download').onclick = () => {
  const drafts = store.drafts();
  if (!drafts.length) {
    byId('description').textContent =
      'No drafts yet. Edit a lesson and its draft appears here.';
    return;
  }
  const text =
    '-- NorthTalk Workshop drafts, ' +
    new Date().toISOString().slice(0, 10) +
    '\n\n' +
    draftsText(drafts, id => lessons.find(item => item.id === id)?.title);
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  link.download = 'workshop-drafts.talk';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
};
dialog.onclick = e => {
  if ((e.target as Element).closest('a')) {
    dialog.close();
  }
};
const pan = byId('pan');
const centreMap = () => {
  const width = pan.clientWidth;
  // Keep the lighthouse marker fully in view on a portrait phone.
  const target = Math.min(
    width * 0.73,
    width - byId('beacon').offsetWidth / 2 - 12,
  );
  pan.scrollLeft = Math.max(0, byId('beacon').offsetLeft - target);
};
window.addEventListener('resize', centreMap);

let lesson = lessons[0]!;
let view: EditorView;
let boatView: EditorView | undefined;
let selected: Frame['owner'] = 'lighthouse';
let worker: Worker | undefined;
let frame: Frame | undefined;
let slow = false;
let dirty = false;
let ticking = 0;
let validation = 0;
let watchdog = 0;
let loaded: Scripts = { source: '' };
let events: string[] = [];
const showOutcome = (text = '') => {
  byId('outcome').textContent = text;
  for (const id of ['explanation', 'exercise', 'tryIt', 'notes']) {
    byId(id).hidden = lesson.control === 'pair' && !text;
  }
};
prediction.oninput = () => showOutcome();

const highlight = StateEffect.define<number>();
const lineState = StateField.define({
  create: () => Decoration.none,
  update(decorations, tr) {
    if (tr.docChanged) {
      return Decoration.none;
    }
    for (const effect of tr.effects) {
      if (effect.is(highlight)) {
        const line = effect.value;
        return line > 0 && line <= tr.state.doc.lines
          ? Decoration.set([
              Decoration.line({ class: 'executing' }).range(
                tr.state.doc.line(line).from,
              ),
            ])
          : Decoration.none;
      }
    }
    return decorations;
  },
  provide: f => EditorView.decorations.from(f),
});
const scripts = () => ({
  source: view.state.doc.toString(),
  boat: boatView?.state.doc.toString(),
});
const boatKey = () => draftName(lesson.id, true);
const notice = (text: string, error = false) => {
  const element = byId('message');
  element.textContent = text;
  element.hidden = !text;
  element.classList.toggle('error', error);
};
const editor = (text: string, boat = false) =>
  new EditorView({
    parent: byId(boat ? 'boatCode' : 'towerCode'),
    state: EditorState.create({
      doc: text,
      extensions: [
        northtalk(),
        lineNumbers(),
        history(),
        lineState,
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({
          'aria-label': boat ? 'Boat Script' : 'Lighthouse Script',
          autocapitalize: 'off',
          spellcheck: 'false',
        }),
        keymap.of([
          {
            key: 'Mod-Enter',
            run: () => {
              run(true);
              return true;
            },
          },
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        EditorView.updateListener.of(update => {
          if (!update.docChanged) {
            return;
          }
          const draft = scripts();
          save(
            boat ? boatKey() : draftName(lesson.id),
            update.state.doc.toString(),
          );
          if (lesson.control === 'pair') {
            showOutcome();
          }
          dirty = draft.source !== loaded.source || draft.boat !== loaded.boat;
          button('step').disabled = dirty;
          clearTimeout(validation);
          byId('feedback').textContent = '';
          notice(dirty ? 'Draft changed. Run to try it.' : '');
          if (dirty) {
            validation = window.setTimeout(
              () => send({ kind: 'validate', ...draft }),
              350,
            );
          }
        }),
      ],
    }),
  });

const showState = () => {
  if (!boatView) {
    return;
  }
  const state = !worker
    ? (selected === 'boat' ? 'Boat' : 'Lighthouse') + ' · stopped'
    : selected === 'boat'
      ? 'Boat · ' + (frame?.boatLabel ?? 'Loading…')
      : 'Lighthouse · ' + (frame?.visible ? 'Light on' : 'Light off');
  if (byId('objectState').textContent !== state) {
    byId('objectState').textContent = state;
  }
};

const selectObject = (name: Frame['owner']) => {
  selected = name;
  const boat = name === 'boat';
  byId('boatCode').hidden = !boat;
  byId('towerCode').hidden = boat;
  for (const id of ['boat', 'boatScript', 'tower', 'towerScript']) {
    const element = button(id);
    if (boatView) {
      element.setAttribute(
        'aria-pressed',
        String(id.startsWith('boat') === boat),
      );
    } else {
      element.removeAttribute('aria-pressed');
    }
  }
  (boat ? boatView : view)?.requestMeasure();
  showState();
};
button('boat').onclick = button('boatScript').onclick = () =>
  selectObject('boat');
button('towerScript').onclick = () => selectObject('lighthouse');

// Open Folio's tab during the click, before the worker builds the link, so
// a popup blocker sees the gesture. A new tab keeps this lesson and its draft
// open, even when storage is blocked and the draft lives only in this page.
let folioTab: Window | null | undefined;
const dropFolioTab = () => {
  folioTab?.close();
  folioTab = undefined;
};
const disconnect = () => {
  dropFolioTab();
  prediction.readOnly = false;
  button('tower').disabled = false;
  clearTimeout(ticking);
  clearTimeout(validation);
  clearTimeout(watchdog);
  watchdog = 0;
  worker?.terminate();
  worker = undefined;
};
const fail = (text: string) => {
  disconnect();
  if (boatView) {
    showState();
    byId('log').textContent = [...events, text].join('\n');
    byId('log').scrollTop = byId('log').scrollHeight;
  }
  byId('counter').hidden = true;
  notice(text, true);
  byId('status').textContent = 'Stopped · edit and Run';
  button('pause').disabled = button('step').disabled = true;
};
const send = (command: Command) => {
  if (!worker) {
    return;
  }
  if (!watchdog) {
    watchdog = window.setTimeout(() => {
      fail(
        'The Script took too long. Edit it or reset the example, then press Run.',
      );
    }, 8000);
  }
  worker.postMessage(command);
};

const render = (data: Frame, counter?: string) => {
  frame = data;
  if (boatView && data.paused && data.owner !== selected && !dirty) {
    selectObject(data.owner);
  }
  showState();
  if (counter) {
    const output = byId('count');
    const value = counter + ' = ' + (data.count ?? 'unavailable');
    if (output.textContent !== value) {
      output.textContent = value;
    }
  }
  const light = byId('light');
  light.hidden = !data.visible;
  light.style.setProperty('--glow', data.fill);
  byId('tower').classList.toggle('used', Boolean(data.line));
  if (data.route && byId('route').textContent !== data.route) {
    byId('route').textContent = data.route;
    byId('route').hidden = false;
  }
  const status = byId('status');
  const description =
    (data.boatLabel ? data.boatLabel + ' · ' : '') +
    (data.visible ? 'Light on' : 'Light off') +
    (data.paused
      ? ' · paused'
      : !boatView && data.runs.length
        ? ' · ' + data.runs.length + ' waiting'
        : '');
  if (status.textContent !== description) {
    status.textContent = description;
  }
  byId('beamState').textContent =
    'beam · ' + (data.visible ? 'visible' : 'hidden') + ' · ' + data.fill;
  byId('runs').replaceChildren(
    ...data.runs.map(run => {
      const row = document.createElement('div');
      row.textContent = run.label;
      if (run.fraction !== undefined) {
        row.style.setProperty('--left', run.fraction * 100 + '%');
      }
      return row;
    }),
  );
  if (!data.runs.length) {
    byId('runs').textContent = 'No active Runs';
  }
  byId('clock').textContent = data.time.toFixed(2) + ' s';
  button('pause').textContent = data.paused ? 'Resume' : 'Pause';
  button('pause').disabled = !data.active;
  button('step').disabled = dirty;
  button('step').textContent = data.active ? 'Step' : 'Step through';
  if (!dirty) {
    view.dispatch({
      effects: highlight.of(data.owner === 'lighthouse' ? data.line : 0),
    });
    boatView?.dispatch({
      effects: highlight.of(data.owner === 'boat' ? data.line : 0),
    });
  }
  if (data.events.length) {
    events = events.concat(data.events).slice(-100);
    byId('log').textContent = events.join('\n');
    byId('log').scrollTop = byId('log').scrollHeight;
  }
  clearTimeout(ticking);
  if (data.active && !data.paused) {
    ticking = window.setTimeout(() => send({ kind: 'tick' }), slow ? 100 : 50);
  }
};

const run = (click: boolean, pair = false) => {
  disconnect();
  showOutcome();
  prediction.readOnly = pair;
  button('tower').disabled = pair;
  frame = undefined;
  dirty = false;
  loaded = scripts();
  save(draftName(lesson.id), loaded.source);
  if (loaded.boat !== undefined) {
    save(boatKey(), loaded.boat);
  }
  notice('');
  byId('light').hidden = true;
  byId('tower').classList.remove('used');
  byId('status').textContent = 'Loading…';
  byId('route').hidden = true;
  byId('route').textContent = '';
  byId('log').textContent =
    loaded.boat === undefined ? 'Waiting for a click' : 'Waiting for a request';
  events = [];
  view.dispatch({ effects: highlight.of(0) });
  boatView?.dispatch({ effects: highlight.of(0) });
  byId('clock').textContent = '0.00 s';
  byId('runs').textContent = byId('beamState').textContent = '';
  button('step').disabled = button('pause').disabled = true;
  const check = lesson.challenge?.check;
  const counter = check && 'counter' in check ? check.counter : undefined;
  byId('counter').hidden = !counter;
  byId('count').textContent = '';
  const session = new Worker(workerUrl, { type: 'module' });
  worker = session;
  showState();
  session.onerror = () =>
    fail('The runtime could not start. Reload the page and try again.');
  session.onmessage = ({ data }: MessageEvent<Reply>) => {
    if (worker !== session) {
      return;
    }
    clearTimeout(watchdog);
    watchdog = 0;
    switch (data.kind) {
      case 'frame':
        render(data, counter);
        if (pair && !data.active) {
          pair = false;
          prediction.readOnly = false;
          button('tower').disabled = false;
          if (!dirty) {
            const guess = prediction.value
              ? `You predicted ${prediction.value} s. `
              : '';
            showOutcome(
              guess +
                (data.darkAt === undefined
                  ? 'The beam never went from light to dark.'
                  : `The light first went out at ${data.darkAt} s.`),
            );
          }
        }
        break;
      case 'validate':
        if (dirty) {
          notice(
            data.message || 'Draft changed. Run to try it.',
            !!data.message,
          );
        }
        break;
      case 'error':
        fail(data.message);
        break;
      case 'share': {
        const url = new URL(data.message);
        if (import.meta.env.DEV) {
          url.pathname = '/folio/index.html';
        }
        const tab = folioTab;
        folioTab = undefined;
        if (tab && !tab.closed) {
          tab.location.href = url.href;
        } else if (tab === null) {
          location.assign(url.href);
        }
        break;
      }
      case 'check':
        byId('feedback').textContent = data.message;
        break;
    }
  };
  send({
    kind: 'start',
    scene: lesson.scene,
    ...loaded,
    click,
    pair,
    counter,
  });
};
button('run').onclick = () => run(true);
button('request').onclick = () => {
  watch.open = true;
  run(true);
};
button('tower').onclick = () => {
  if (boatView) {
    selectObject('lighthouse');
    return;
  }
  if (dirty) {
    notice('Press Run to use your changes.');
    return;
  }
  if (!worker) {
    run(true);
    return;
  }
  if (frame?.paused) {
    notice('Resume the Run before clicking the lighthouse.');
    return;
  }
  notice('');
  // Early clicks queue behind start, even before the first frame arrives.
  send({ kind: 'click' });
};
button('reset').onclick = () => {
  prediction.value = '';
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: lesson.source },
  });
  if (boatView && lesson.boat !== undefined) {
    boatView.dispatch({
      changes: { from: 0, to: boatView.state.doc.length, insert: lesson.boat },
    });
  }
  run(false);
};
button('check').onclick = () => {
  if (!lesson.challenge) {
    return;
  }
  if (!worker) {
    run(false);
  }
  byId('feedback').textContent = 'Checking…';
  send({ kind: 'check', check: lesson.challenge.check, ...scripts() });
};
byId<HTMLFormElement>('experiment').onsubmit = event => {
  event.preventDefault();
  watch.open = true;
  run(true, true);
};
button('pause').onclick = () => {
  clearTimeout(ticking);
  notice('');
  send({ kind: frame?.paused ? 'resume' : 'pause' });
};
button('step').onclick = () => {
  clearTimeout(ticking);
  send({ kind: 'step' });
};
button('speed').onclick = () => {
  slow = !slow;
  button('speed').setAttribute('aria-pressed', String(slow));
};
const share = () => {
  if (!worker) {
    run(false);
  }
  dropFolioTab();
  folioTab = window.open('', '_blank');
  if (folioTab) {
    folioTab.opener = null;
  }
  send({ kind: 'share', ...scripts() });
};
button('share').onclick = share;
button('transferOpen').onclick = share;
button('inspect').onclick = () => {
  watch.open = true;
  byId('scene').scrollIntoView({ block: 'start' });
  watch.querySelector('summary')!.focus({ preventScroll: true });
};
watch.ontoggle = () => {
  byId('log').scrollTop = byId('log').scrollHeight;
};
byId('colours').onclick = e => {
  const colour = (e.target as HTMLElement).dataset.colour;
  if (!colour) {
    return;
  }
  const fill = /^(\s*set\s+the\s+fill\s+of\s+beam\s+to\s+")#[\da-f]{6}"/im.exec(
    scripts().source,
  );
  if (!fill) {
    notice('Use a colour literal like set the fill of beam to "#ffcf68".');
    return;
  }
  const from = fill.index + fill[1]!.length;
  view.dispatch({
    changes: { from, to: from + 7, insert: colour },
  });
  run(true);
};

const prose = (id: string, text: string) => {
  byId(id).replaceChildren(
    ...text.split('`').map((part, index) => {
      if (index % 2 === 0) {
        return document.createTextNode(part);
      }
      const code = document.createElement('code');
      code.textContent = part;
      return code;
    }),
  );
};
let stopBeacon: (() => void) | undefined;
let previewSource: string | undefined;
button('previewSignal').onclick = () => {
  previewSource = scripts().source;
  location.hash = 'map-preview';
};
const navigate = () => {
  stopBeacon?.();
  stopBeacon = undefined;
  const preview = location.hash === '#map-preview' ? previewSource : undefined;
  previewSource = undefined;
  disconnect();
  const index = lessons.findIndex(item => location.hash === '#' + item.id);
  byId('map').hidden = index >= 0;
  byId('work').hidden = index < 0;
  byId('mapLink').classList.toggle('selected', index < 0);
  button('contents').classList.toggle('selected', index >= 0);
  window.scrollTo(0, 0);
  if (index < 0) {
    document.title = 'Northhaven · NorthTalk Workshop';
    const last = lessons.find(item => item.id === read('last'));
    if (last) {
      byId<HTMLAnchorElement>('begin').href = '#' + last.id;
      byId('begin').textContent = 'Continue lesson ' + last.number + ' →';
    }
    centreMap();
    const project = lessons.find(item => item.control === 'beacon')!;
    stopBeacon = showBeacon(
      project.source,
      workerUrl,
      store.key('map:beacon'),
      preview,
    );
    if (preview !== undefined) {
      byId('previewTitle').focus({ preventScroll: true });
    }
    return;
  }
  lesson = lessons[index]!;
  save('last', lesson.id);
  document.title = lesson.title + ' · NorthTalk Workshop';
  for (const key of [
    'title',
    'intro',
    'action',
    'explanation',
    'tryIt',
    'note',
  ] as const) {
    prose(key, lesson[key]);
  }
  byId('number').textContent =
    (lesson.preview ? 'Preview · ' : 'Lesson ') +
    String(lesson.number).padStart(2, '0');
  byId('previewSignal').hidden = lesson.control !== 'beacon';
  byId('transfer').hidden = lesson.control !== 'beacon';
  byId('colours').hidden =
    lesson.control !== 'colours' && lesson.control !== 'beacon';
  byId('experiment').hidden = lesson.control !== 'pair';
  prediction.value = '';
  byId('exercise').textContent = lesson.exercise;
  byId('challenge').hidden = !lesson.challenge;
  if (lesson.challenge) {
    button('check').textContent = lesson.challenge.check.label;
    prose('hint', lesson.challenge.hint);
    prose('solutionNote', lesson.challenge.solutionNote);
    byId('solution').textContent = lesson.challenge.solution;
  }
  byId('feedback').textContent = '';
  for (const details of document.querySelectorAll('details')) {
    details.open = false;
  }
  const withBoat = lesson.boat !== undefined;
  watch.open = lesson.control === 'pair' || withBoat;
  for (const id of ['boat', 'objects', 'objectState', 'request']) {
    byId(id).hidden = !withBoat;
  }
  byId('filename').hidden = withBoat;
  button('tower').setAttribute(
    'aria-label',
    withBoat ? 'Select lighthouse' : 'Click the lighthouse',
  );
  byId('handlerTitle').textContent = withBoat
    ? 'Boat and lighthouse'
    : 'Lighthouse · click Handler';
  const prev = byId<HTMLAnchorElement>('previous');
  prev.href = '#' + (lessons[index - 1]?.id ?? 'map');
  prev.textContent = index ? '← Back' : '← Map';
  const next = byId<HTMLAnchorElement>('next');
  const following = lessons[index + 1];
  next.href = '#' + (following?.id ?? 'map');
  next.textContent = !following
    ? 'Town map →'
    : following.preview
      ? 'Preview lesson ' + following.number + ' →'
      : 'Next lesson →';
  view?.destroy();
  boatView?.destroy();
  view = editor(read(draftName(lesson.id)) ?? lesson.source);
  boatView =
    lesson.boat === undefined
      ? undefined
      : editor(read(boatKey()) ?? lesson.boat, true);
  selectObject(withBoat ? 'boat' : 'lighthouse');
  run(false);
  byId('title').focus({ preventScroll: true });
};
window.addEventListener('hashchange', navigate);
navigate();
if (import.meta.env.DEV) {
  const variants = ['Guide first', 'Stage first', 'Notebook'];
  const url = new URL(location.href);
  const bar = byId('variants');
  let variant = 0;
  const change = (delta: number) => {
    variant = (variant + delta + variants.length) % variants.length;
    const key = 'ABC'[variant]!;
    byId('layout').dataset.variant = key;
    bar.querySelector('span')!.textContent = key + ' · ' + variants[variant];
    const current = new URL(location.href);
    current.searchParams.set('variant', key);
    window.history.replaceState(null, '', current);
  };

  change(Math.max(0, 'ABC'.indexOf(url.searchParams.get('variant') ?? 'A')));
  bar
    .querySelectorAll('button')
    .forEach((item, index) => (item.onclick = () => change(index ? 1 : -1)));
  document.addEventListener('keydown', event => {
    if (
      dialog.open ||
      byId('work').hidden ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      (event.target as Element).closest('input,textarea,[contenteditable]')
    ) {
      return;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      change(event.key === 'ArrowLeft' ? -1 : 1);
    }
  });
}
