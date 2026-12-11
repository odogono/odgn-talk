import { expect, test } from 'bun:test';
import { bool, parseInstant, text } from '@northtalk/ts';
import { SessionHost } from '@northtalk/ts/session';
import {
  SessionDriver,
  type DriverEvent,
  type SessionDriverOptions,
} from '../src/session-driver';

const start = parseInstant('2026-09-30T10:00:00Z');

// A Session Host and its driver over a fake Clock and fake timers.
const driven = (options: Partial<SessionDriverOptions> = {}) => {
  let ms = 0;
  const now = () => start + BigInt(ms) * 1000n;
  const timers: { at: number; fire: () => void }[] = [];
  const host = new SessionHost({ now });
  const events: DriverEvent[] = [];
  const driver = new SessionDriver(host, {
    now,
    emit: event => events.push(event),
    timer: (delay, fire) => {
      const timer = { at: ms + delay, fire };
      timers.push(timer);
      return () => timers.splice(timers.indexOf(timer), 1);
    },
    help: ['Intro.'],
    ...options,
  });
  // Moves the fake Clock on, firing each timer as it falls due.
  const advance = (by: number) => {
    const until = ms + by;
    for (;;) {
      const due = timers
        .filter(t => t.at <= until)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) {
        break;
      }
      timers.splice(timers.indexOf(due), 1);
      ms = Math.max(ms, due.at);
      due.fire();
    }
    ms = until;
  };
  // The events since the last call.
  const take = () => events.splice(0);
  const lines = () =>
    take().flatMap(e =>
      e.k === 'output' ? e.lines : e.k === 'note' ? [e.text] : [],
    );
  return { host, driver, timers, advance, take, lines };
};

test('queues lines while the session sleeps, and runs them when it wakes', () => {
  const { driver, timers, advance, take, lines } = driven();
  driver.input('on nap\n wait 2 s\n say "done"\nend nap');
  take();
  driver.input('nap and wait');
  expect(take()).toEqual([{ k: 'prompt', prompt: 'sleeping' }]);
  expect(timers.map(t => t.at)).toEqual([2000]);
  driver.input('say "next"');
  driver.input('say "last"');
  expect(take()).toEqual([]);
  expect(driver.prompt).toBe('sleeping');
  advance(1999);
  expect(take()).toEqual([]);
  advance(1);
  expect(lines()).toEqual(['done', 'next', 'last']);
  expect(driver.prompt).toBe('entry');
});

test('wakes at a background deadline, but not on a virtual Clock', () => {
  const { driver, timers, advance, lines } = driven();
  driver.input('on later\n wait 1 s\n say "later"\nend later');
  driver.input('send later to session');
  expect(driver.prompt).toBe('entry');
  expect(timers.map(t => t.at)).toEqual([1000]);
  lines();
  advance(1000);
  expect(lines()).toEqual(['[session/r2] later']);
  expect(timers).toEqual([]);

  const virtual = driven();
  virtual.driver.input(':clock virtual 2026-09-30T10:00:00Z');
  virtual.driver.input('on later\n wait 1 s\n say "later"\nend later');
  virtual.driver.input('later and wait');
  // A virtual Clock's deadlines wait for `:clock advance`, not a timer.
  expect(virtual.driver.prompt).toBe('entry');
  expect(virtual.host.nextDeadline).toBeDefined();
  expect(virtual.timers).toEqual([]);
  virtual.lines();
  virtual.driver.input(':clock advance 1 s');
  expect(virtual.lines()).toEqual(['[session/r1] later']);
});

test('refuses lines while a debugger holds the session paused', () => {
  const { host, driver, take } = driven();
  driver.input('on boom\n put 1 / 0 into x\nend boom');
  host.debugController()!.pauseOn({ error: true });
  take();
  driver.input('boom');
  expect(take()).toEqual([{ k: 'prompt', prompt: 'paused' }]);
  driver.input('say "hi"');
  expect(take()).toEqual([
    {
      k: 'note',
      level: 'warning',
      text: 'The session is paused: continue the debugger first.',
    },
    { k: 'prompt', prompt: 'paused' },
  ]);
  host.debugController()!.pauseOn({ error: false });
  host.continueDebug('resume');
  driver.settle();
  expect(driver.prompt).toBe('entry');
});

test('passes the commands a pause allows to a paused session', () => {
  const { host, driver, take, lines } = driven();
  driver.input(
    'function work\n try\n  throw "boom"\n offer skip\n  return 0\n end try\nend work',
  );
  take();
  host.debugController()!.pauseOn({ recoveryPause: true });
  driver.input('work()');
  expect(take()).toEqual([
    {
      k: 'output',
      lines: [
        '! recovery pause error {code: "boom"} at session+1:3:3',
        '  skip()  session+1:4:2',
      ],
    },
    { k: 'prompt', prompt: 'paused' },
  ]);
  driver.input(':runs');
  expect(lines()).toEqual([
    'The session is paused: continue the debugger first.',
  ]);
  // `:fix` is allowed at any pause, so it reaches the Host.
  driver.input(':fix session/r9 nowhere.talk');
  expect(lines()).toEqual(['! bad arguments']);
  driver.input(':choose nope()');
  expect(lines()).toEqual(['! choice refused: There is no offer nope']);
  expect(driver.prompt).toBe('paused');
  driver.input(':choose skip');
  expect(lines()).toEqual(['0']);
  expect(driver.prompt).toBe('entry');
  driver.input(':unwind');
  expect(lines()).toEqual(['! no recovery pause']);
});

test('collects a multiline Entry, including a Session Command', () => {
  const { driver, take, lines } = driven();
  driver.input('function f n');
  expect(take()).toEqual([{ k: 'prompt', prompt: 'continue' }]);
  driver.input(' return n * 2');
  driver.input('end f');
  expect(take().at(-1)).toEqual({ k: 'prompt', prompt: 'entry' });
  driver.input('f(');
  driver.input('21)');
  expect(lines()).toEqual(['42']);
  driver.input(':fuel f(');
  expect(driver.prompt).toBe('continue');
  driver.input('1)');
  expect(lines()).toEqual(['2', expect.stringMatching(/^fuel \{/u)]);
});

test(':help prints the Session Commands, and :quit ends the session', () => {
  const { driver, take, lines } = driven();
  driver.input(':help');
  const help = lines();
  expect(help.slice(0, 2)).toEqual(['Intro.', '']);
  expect(help).toContain('  :quit');
  driver.input(':help quit');
  expect(lines()).toEqual([':quit', '  Ends the session']);
  driver.input(':quit');
  expect(take()).toEqual([{ k: 'prompt', prompt: 'closed' }]);
  driver.input('1');
  expect(take()).toEqual([]);

  const page = driven({ noQuit: 'Close the page.' });
  page.driver.input(':help');
  expect(page.lines()).not.toContain('  :quit');
  page.driver.input(':quit');
  expect(page.lines()).toEqual(['Close the page.']);
  expect(page.driver.prompt).toBe('entry');
});

test('an interrupt cancels a sleeping Run, or drops an unfinished Entry', () => {
  const { driver, timers, take, lines } = driven();
  expect(driver.interrupt()).toBe(false);
  driver.input('function f n');
  take();
  expect(driver.interrupt()).toBe(true);
  expect(take()).toEqual([
    { k: 'note', level: 'info', text: '(Entry dropped)' },
    { k: 'prompt', prompt: 'entry' },
  ]);
  driver.input('on nap\n wait 2 s\n say "done"\nend nap');
  driver.input('nap and wait');
  driver.input('say "queued"');
  lines();
  expect(driver.interrupt()).toBe(true);
  expect(timers).toEqual([]);
  expect(lines()).toEqual(['! cancelled', 'queued']);
  expect(driver.prompt).toBe('entry');
});

test('end() enters an unfinished Entry once the session wakes, and closes', () => {
  const { driver, advance, take, lines } = driven();
  driver.input('on nap\n wait 1 s\n say "done"\nend nap');
  driver.input('nap and wait');
  driver.input('say');
  driver.input('"queued" &');
  take();
  driver.end();
  expect(driver.prompt).toBe('sleeping');
  advance(1000);
  const events = take();
  expect(events.at(-1)).toEqual({ k: 'prompt', prompt: 'closed' });
  expect(events.flatMap(e => (e.k === 'output' ? e.lines : []))).toEqual([
    'done',
    '! wrong argument count at 1:1',
    '! unexpected token at 1:11',
  ]);
  expect(lines()).toEqual([]);
});

test('asks a user prompt once, and takes its answer from a line or a dialog', () => {
  const { driver, take, lines } = driven({
    answerLine: (_prompt, line) =>
      line === '?' ? undefined : line === 'y' ? bool(true) : bool(false),
  });
  driver.input(':grant user user');
  driver.input(
    'on sure\n ask user to confirm "Sure?" and wait\n say it\nend sure',
  );
  take();
  driver.input('sure and wait');
  const question: DriverEvent = {
    k: 'question',
    call: 'session/r1.c1',
    prompt: { k: 'confirm', message: 'Sure?' },
  };
  expect(take()).toEqual([question, { k: 'prompt', prompt: 'user' }]);
  driver.input('?');
  expect(take()).toEqual([question, { k: 'prompt', prompt: 'user' }]);
  driver.input('y');
  expect(lines()).toEqual(['true']);
  expect(driver.prompt).toBe('entry');
  driver.input('sure and wait');
  take();
  driver.answer(bool(false));
  expect(lines()).toEqual(['false']);
});

test('without a line parser, a typed line is refused while a prompt waits', () => {
  const { driver, take, lines } = driven();
  driver.input(':grant user user');
  driver.input('ask user to enter "Name?" and wait');
  take();
  driver.input('Ann');
  expect(lines()).toEqual(['Answer the prompt first, or cancel the Run.']);
  driver.answer(text('Ann'));
  expect(driver.prompt).toBe('entry');
  driver.answer(text('again'));
  expect(lines()).toEqual(['No prompt is waiting for an answer.']);
});
