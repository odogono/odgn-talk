// Dedicated page without main.js; browses until an Error leaves Recovery
// Offers nothing chose, then makes a Debugger Choice in the Variables
// window's offers strip (ADR 0196).
import { createElement, createProject } from '../src/model';
import { mountPlay } from '../src/play-view';
import { mountStack } from '../src/stack';

const assert = (value: unknown, message: string) => {
  if (!value) {
    throw new Error(message);
  }
};
const until = async (check: () => boolean, message: string) => {
  for (let i = 0; i < 150; i++) {
    if (check()) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(message);
};

const project = createProject('Recovery');
const go = createElement('button', 'go');
go.script = [
  'function convert v',
  ' try',
  '  throw "bad"',
  ' offer useValue x',
  '  return x',
  ' offer skip',
  '  return "skipped"',
  ' end try',
  'end convert',
  'on click {button: 0}',
  ' set the label of me to convert(1)',
  'end click',
].join('\n');
project.pages[0]!.elements.push(go);
const shell = mountStack(project);
mountPlay(shell);
const play = () =>
  document.querySelector<HTMLButtonElement>('#play-controls [data-play]')!;
const pause = () =>
  document.querySelectorAll<HTMLButtonElement>('#play-controls button')[1]!;
const button = () =>
  document.querySelector<HTMLElement>('#reader [data-element="go"]')!;
const strip = () => document.querySelector<HTMLElement>('.offers-strip');
const offer = (label: string) =>
  [...(strip()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
    b => b.textContent === label,
  );
const problems = () => document.querySelectorAll('#error-list li').length;
// An offer's open argument field, and submitting its choice.
const field = () =>
  document.querySelector<HTMLInputElement>('.offer-args input')!;
const choose = () =>
  document.querySelector<HTMLFormElement>('.offer-args')!.requestSubmit();

export const runBrowserTests = async () => {
  const results: { error?: string; name: string; passed: boolean }[] = [];
  const test = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
      results.push({ name, passed: true });
    } catch (error) {
      results.push({ name, passed: false, error: String(error) });
    }
  };
  await test('a Recovery Pause opens the Variables window on its offers', async () => {
    const recovery = document.querySelector<HTMLInputElement>(
      '#recovery-pause input',
    )!;
    assert(recovery.checked, 'Pause to choose recovery started off');
    assert(
      document.getElementById('variables-window')!.hidden,
      'The Variables window started open',
    );
    play().click();
    await until(() => !pause().disabled, 'Browse never started');
    button().click();
    await until(() => !!strip(), 'No offers strip showed');
    assert(
      !document.getElementById('variables-window')!.hidden,
      'The Variables window stayed closed',
    );
    const heading = document.querySelector('.variables-stopped h3')!;
    assert(
      heading.textContent === 'Recovery Pause: bad',
      `The heading read ${heading.textContent}`,
    );
    const labels = [...strip()!.querySelectorAll('button')].map(
      b => b.textContent,
    );
    assert(
      JSON.stringify(labels) ===
        JSON.stringify(['useValue(x)', 'skip()', 'Unwind']),
      `The strip offered ${labels.join(', ')}`,
    );
    assert(
      offer('useValue(x)')!.title === 'Declared in go · line 4',
      `The offer's title read ${offer('useValue(x)')!.title}`,
    );
    assert(pause().textContent === 'Resume', 'Play was not paused');
  });

  await test('an offer with a parameter takes an argument, refusing a bad one', async () => {
    offer('useValue(x)')!.click();
    await until(() => !!document.querySelector('.offer-args'), 'No field');
    field().value = 'v +';
    choose();
    await until(
      () => !!document.querySelector('.offer-refused'),
      'A bad argument was not refused',
    );
    assert(!!strip(), 'A refusal ended the pause');
    assert(field().value === 'v +', 'A refusal closed the field');
    // The argument runs in the innermost frame, where `v` is 1.
    field().value = '"chose " & v';
    choose();
    await until(() => !strip(), 'The choice kept the pause');
    await until(
      () => button().textContent === 'chose 1',
      `The button read ${button().textContent}`,
    );
    assert(pause().textContent === 'Pause', 'Choosing did not resume Play');
    assert(problems() === 0, 'A recovered Run listed a problem');
  });

  await test('Unwind ends the Run with its error and resumes', async () => {
    button().click();
    await until(() => !!strip(), 'The Run did not pause again');
    offer('Unwind')!.click();
    await until(() => !strip(), 'Unwind kept the pause');
    await until(() => problems() === 1, 'The unwound error was not listed');
    assert(pause().textContent === 'Pause', 'Unwind did not resume Play');
    play().click();
    await until(() => play().textContent === 'Play', 'Browse did not stop');
  });

  await test('Present never pauses for recovery', async () => {
    document.getElementById('present-project')!.click();
    await until(
      () => document.body.classList.contains('playing') && !!button(),
      'Present to start',
    );
    button().click();
    await until(() => problems() === 1, 'The error was not listed');
    assert(!strip(), 'Present stopped in a Recovery Pause');
    play().click();
    await until(
      () => !document.body.classList.contains('playing'),
      'Present to stop',
    );
  });
  return results;
};
