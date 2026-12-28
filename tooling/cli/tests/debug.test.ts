import { expect, test } from 'bun:test';
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  linkSync,
  symlinkSync,
  readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const main = resolve(import.meta.dir, '../src/main.ts');
test('debug --trace replays a Trace Case with reverse steps and Host Input seeking', () => {
  const trace = resolve(
    import.meta.dir,
    '../../../corpus/counters/lifetime/case.trace',
  );
  const result = Bun.spawnSync(
    [process.execPath, main, 'debug', '--trace', trace],
    {
      stdin: new TextEncoder().encode(
        ':break s:3\n:continue\n:vars\n:step\n:back\n:input 0\n:clear\n:continue\n:quit\n',
      ),
    },
  );
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain('NorthTalk replay debugger');
  expect(result.stdout.toString()).toContain('paused breakpoint s:3:');
  expect(result.stdout.toString()).toContain('Host Input 0');
  expect(result.stdout.toString()).toContain('end of Trace');
  expect(result.stderr.toString()).toBe('');
});
test('debug CLI runs a Script, steps, inspects and resumes through piped commands', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-debug-'));
  try {
    const file = join(dir, 'demo.talk');
    writeFileSync(
      file,
      'script variable n = 0\non go\n put 1 into n\n put 2 into n\n return n\nend',
    );
    const result = Bun.spawnSync(
      [
        process.execPath,
        main,
        'debug',
        file,
        '--trace',
        join(dir, 'demo.trace'),
      ],
      {
        stdin: new TextEncoder().encode(
          ':break 3\n:run go\n:vars\n:step\n:runs\n:vars\n:continue\n:quit\n',
        ),
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain('paused breakpoint demo:3:');
    expect(result.stdout.toString()).toContain('[demo] n = 0');
    expect(result.stdout.toString()).toContain('paused step demo:4:');
    expect(result.stdout.toString()).toContain('[demo] n = 1');
    expect(result.stdout.toString()).toMatch(/segment 1 fuel \d+/);
    expect(result.stdout.toString()).toContain('completed 2');
    expect(result.stderr.toString()).toBe('');
    const recorded = readFileSync(join(dir, 'demo.trace'), 'utf8');
    expect(recorded).toContain('> load demo');
    expect(recorded).toContain('> pump');
    expect(recorded).not.toContain('> vars');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('debug CLI copies a Script Variable in source form', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-debug-'));
  try {
    const file = join(dir, 'demo.talk');
    writeFileSync(
      file,
      [
        'script variable day = nothing',
        'script variable said = nothing',
        'script variable f = nothing',
        'on go',
        ' put ["2026-09-27" as civil date] into day',
        ' put {`"x`: quote & "hi"} into said',
        ' put g into f',
        ' return 1',
        'end',
        'function g n',
        ' return n',
        'end g',
      ].join('\n'),
    );
    const result = Bun.spawnSync([process.execPath, main, 'debug', file], {
      stdin: new TextEncoder().encode(
        ':break 8\n:run go\n:copy day\n:copy said\n:copy f\n:copy nope\n:copy\n:continue\n:quit\n',
      ),
    });
    expect(result.exitCode).toBe(0);
    const out = result.stdout.toString();
    expect(out).toContain('[demo] day = [("2026-09-27" as civil date)]');
    expect(out).toContain('[demo] said = {`"x`: `"hi`}');
    expect(out).toContain(
      '[demo] f is not readable as source: <function demo:g>',
    );
    expect(result.stderr.toString()).toBe(
      'No Script Variable is named nope\nUsage: :copy <name>\n',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('debug CLI lists a Recovery Pause and takes a choice', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-debug-'));
  try {
    const file = join(dir, 'pick.talk');
    writeFileSync(
      file,
      [
        'function work',
        ' try',
        '  throw "boom"',
        ' offer useValue value',
        '  return value',
        ' offer skip',
        '  return 0',
        ' end try',
        'end work',
        'on go',
        ' return work()',
        'end go',
      ].join('\n'),
    );
    const debug = (input: string) =>
      Bun.spawnSync([process.execPath, main, 'debug', file], {
        stdin: new TextEncoder().encode(input),
      });
    const chosen = debug(
      ':choose skip\n:recovery on\n:run go\n:choose useValue\n:choose useValue([1, "a, b"])\n:quit\n',
    );
    expect(chosen.stdout.toString()).toContain(
      [
        'paused recoveryPause pick/r1',
        '! recovery pause error {code: "boom"} at pick:3:3',
        '  useValue(value)  pick:4:2',
        '  skip()  pick:6:2',
        'pick/r1 completed [1, "a, b"]',
      ].join('\n'),
    );
    expect(chosen.stderr.toString()).toBe(
      ':choose needs a Recovery Pause\nchoice refused: The offer useValue takes 1 argument(s), not 0\n',
    );
    const declined = debug(':recovery on\n:run go\n:unwind\n:quit\n');
    expect(declined.stdout.toString()).toContain('pick/r1 errored');
    expect(declined.exitCode).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('debug CLI validates usage and load diagnostics', () => {
  expect(Bun.spawnSync([process.execPath, main, 'debug']).exitCode).toBe(2);
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-debug-'));
  try {
    const file = join(dir, 'bad.talk');
    writeFileSync(file, 'on go\n put + into x\nend');
    const result = Bun.spawnSync([process.execPath, main, 'debug', file], {
      stdin: new Uint8Array(),
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain('unexpected token');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('debug CLI pumps a suspension deadline and keeps the pending step over', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-debug-'));
  const file = join(dir, 'waiting.talk');
  writeFileSync(file, 'on go\n wait 10 ms\n return 2\nend');
  const child = Bun.spawn([process.execPath, main, 'debug', file], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  try {
    child.stdin.write(':break 2\n:run go\n:over\n');
    child.stdin.flush();
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let output = '';
    while (!output.includes('paused step waiting:3:')) {
      const chunk = await reader.read();
      if (chunk.done) {
        throw new Error(`Debugger ended before the step: ${output}`);
      }
      output += decoder.decode(chunk.value, { stream: true });
    }
    child.stdin.write(':runs\n:continue\n:quit\n');
    child.stdin.end();
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      output += decoder.decode(chunk.value, { stream: true });
    }
    expect(await child.exited).toBe(0);
    expect(output).toContain('segment 2 fuel');
    expect(output).toContain('completed 2');
    expect(await new Response(child.stderr).text()).toBe('');
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const alias of ['same', 'relative', 'symlink', 'hardlink']) {
  test(`debug CLI refuses a ${alias} source alias as its Trace output`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'northtalk-debug-'));
    try {
      const file = join(dir, 'demo.talk');
      const source = 'on go\n return 2\nend';
      writeFileSync(file, source);
      let trace = file;
      if (alias === 'relative') {
        trace = dir + '/./demo.talk';
      }
      if (alias === 'symlink' || alias === 'hardlink') {
        trace = join(dir, 'trace');
        if (alias === 'symlink') {
          symlinkSync(file, trace);
        } else {
          linkSync(file, trace);
        }
      }
      const result = Bun.spawnSync(
        [process.execPath, main, 'debug', file, '--trace', trace],
        { stdin: new Uint8Array() },
      );
      expect(result.exitCode).toBe(2);
      expect(result.stderr.toString()).toContain(
        'Trace file must differ from Script source',
      );
      expect(readFileSync(file, 'utf8')).toBe(source);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

// Drive the debugger a step at a time: write each input, then read stdout
// until its expected text, so a test can edit the file while paused.
const session = async (
  file: string,
  steps: { edit?: string; input: string; until?: string }[],
) => {
  const child = Bun.spawn([process.execPath, main, 'debug', file], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let output = '';
  try {
    for (const step of steps) {
      if (step.edit !== undefined) {
        writeFileSync(file, step.edit);
      }
      child.stdin.write(step.input);
      child.stdin.flush();
      while (step.until && !output.includes(step.until)) {
        const chunk = await reader.read();
        if (chunk.done) {
          throw new Error(`Debugger ended before "${step.until}": ${output}`);
        }
        output += decoder.decode(chunk.value, { stream: true });
      }
    }
    child.stdin.end();
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      output += decoder.decode(chunk.value, { stream: true });
    }
    return {
      code: await child.exited,
      output,
      errors: await new Response(child.stderr).text(),
    };
  } finally {
    child.kill();
  }
};

const sending =
  'script variable n = 0\non go\n send ping to me\n put 1 into n\n return n\nend\non ping\nend';

test('debug CLI :reload while paused is Fix and Continue', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-debug-'));
  const file = join(dir, 'fix.talk');
  writeFileSync(file, sending);
  try {
    const { code, output, errors } = await session(file, [
      { input: ':break 4\n:run go\n', until: 'paused breakpoint fix:4:' },
      {
        edit: sending.replace('put 1', 'put 2'),
        input: ':reload\n',
        until: '[y/N]',
      },
      { input: 'y\n', until: 'paused step fix:' },
      { input: ':vars\n:clear\n:continue\n:quit\n' },
    ]);
    expect(code).toBe(0);
    expect(output).toContain('happen again:\n  send ping to fix');
    expect(output).toContain('paused step fix:3:15 fix/r2');
    expect(output).toContain('[fix] n = 0');
    // go runs again first, from the head of the mailbox; then both pings
    // run, the first rewound Run's and the rerun's.
    expect(output).toContain(
      'fix/r2 completed 2\nfix/r3 completed nothing\nfix/r4 completed nothing',
    );
    expect(errors).toBe('');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('debug CLI keeps the paused Run when Fix and Continue is declined', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-debug-'));
  const file = join(dir, 'fix.talk');
  writeFileSync(file, sending);
  try {
    const { output, errors } = await session(file, [
      { input: ':break 4\n:run go\n', until: 'paused breakpoint fix:4:' },
      {
        edit: sending.replace('put 1', 'put 2'),
        input: ':reload\n',
        until: '[y/N]',
      },
      { input: '\n', until: 'not reloaded' },
      { input: ':continue\n', until: 'completed 1' },
      // Not paused, :reload is an ordinary Reload.
      { input: ':reload\n', until: 'reloaded' },
      { input: ':quit\n' },
    ]);
    expect(output).toContain('fix/r1 completed 1');
    expect(errors).toBe('');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('debug CLI refuses Fix and Continue past a Suspension Point', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-debug-'));
  const file = join(dir, 'fix.talk');
  const waiting =
    'script variable n = 0\non go\n wait 1 ms\n put 1 into n\nend';
  writeFileSync(file, waiting);
  try {
    const { output, errors } = await session(file, [
      { input: ':break 4\n:run go\n', until: 'paused breakpoint fix:4:' },
      { input: ':reload\n:continue\n:quit\n' },
    ]);
    expect(errors).toContain(
      "fix/r1 has passed a Suspension Point, so it can't be rewound; :continue first",
    );
    expect(output).not.toContain('[y/N]');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('debug CLI supports .nt breakpoints, watches, Fix and Continue, and raw Trace', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-debug-nt-'));
  const file = join(dir, 'calc.nt');
  const trace = join(dir, 'calc.trace');
  writeFileSync(
    file,
    [
      '// comment shifts generated lines',
      'state total = 0',
      'on go() {',
      '  add = 10',
      '  items = ["a", "b"]',
      '  total = add + 5',
      '  return items[1]',
      '}',
      '',
    ].join('\n'),
  );
  try {
    const result = Bun.spawnSync(
      [process.execPath, main, 'debug', file, '--trace', trace],
      {
        stdin: new TextEncoder().encode(
          ':break 6\n:run go\n:eval add + 1\n:eval items[0]\n:continue\n:quit\n',
        ),
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe('');
    const output = result.stdout.toString();
    expect(output).toContain('breakpoint calc:6:');
    expect(output).toContain('paused breakpoint calc:6:');
    expect(output).toContain('11');
    expect(output).toContain('"a"');
    expect(output).toContain('calc/r1 completed "b"');
    // Raw trace keeps the generated `.talk` load and run records intact.
    const rawTrace = readFileSync(trace, 'utf8');
    expect(rawTrace).toContain('> load calc ');
    expect(rawTrace).toContain('outcome=completed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('debug CLI maps .nt Core load, reload, and unpaused runtime error positions to authored lines', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-debug-nt-err-'));
  try {
    // 1. Initial Core LoadError (duplicate constant shifted by comments).
    const dupFile = join(dir, 'dup.nt');
    writeFileSync(
      dupFile,
      [
        '// comment 1',
        '// comment 2',
        'const dup = 1',
        'const dup = 2',
        'on go() {',
        '  return dup',
        '}',
        '',
      ].join('\n'),
    );
    const badLoad = Bun.spawnSync([process.execPath, main, 'debug', dupFile], {
      stdin: new Uint8Array(),
    });
    expect(badLoad.exitCode).toBe(2);
    expect(badLoad.stderr.toString()).toContain(`${dupFile}:4:`);

    // 2. Runtime error with :errors off reports authored `.nt` line 5 (not generated line 3).
    const errFile = join(dir, 'boom.nt');
    writeFileSync(
      errFile,
      [
        '// shift 1',
        '// shift 2',
        'on go() {',
        '  x = 10',
        '  y = x / 0',
        '  return y',
        '}',
        '',
      ].join('\n'),
    );
    const runtimeErr = Bun.spawnSync(
      [process.execPath, main, 'debug', errFile],
      {
        stdin: new TextEncoder().encode(':run go\n:quit\n'),
      },
    );
    expect(runtimeErr.exitCode).toBe(1);
    expect(runtimeErr.stdout.toString()).toContain('at boom:5:9');

    // 3. Reloading a `.nt` file with a Core compile/load error maps authored lines
    // both during paused Fix-and-Continue and during unpaused :reload.
    const badReload = [
      '// shift 1',
      '// shift 2',
      'const dup = 1',
      'const dup = 2',
      'on go() {',
      '  return dup',
      '}',
      '',
    ].join('\n');
    const { errors } = await session(errFile, [
      { input: ':break 4\n:run go\n', until: 'paused breakpoint boom:4:' },
      {
        edit: badReload,
        input: ':reload\n:continue\n:reload\n:quit\n',
      },
    ]);
    const matches = errors.split(`${errFile}:4:`).length - 1;
    expect(matches).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
