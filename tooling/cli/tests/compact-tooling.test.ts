import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const main = resolve(import.meta.dir, '../src/main.ts');
const runCli = (args: string[]) => {
  const result = Bun.spawnSync([process.execPath, main, ...args]);
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
};

describe('CLI Compact (.nt) formatting and test discovery', () => {
  test('northtalk fmt formats .nt files in place and supports --check', () => {
    const dir = mkdtempSync(join(tmpdir(), 'northtalk-fmt-nt-'));
    try {
      const ntFile = join(dir, 'greet.nt');
      const talkFile = join(dir, 'legacy.talk');
      writeFileSync(
        ntFile,
        "/// Greets someone.\non   start( args ) {\n  name='Guest'\n  say(`Hello ${name}`)\n}\n",
      );
      writeFileSync(talkFile, 'on go\nput 1 into x\nend go\n');

      // --check reports unformatted `.nt` file.
      const checkBefore = runCli(['fmt', '--check', ntFile]);
      expect(checkBefore.code).toBe(1);
      expect(checkBefore.stderr).toContain('not formatted');

      // Format both `.nt` and `.talk` in one invocation.
      const formatted = runCli(['fmt', ntFile, talkFile]);
      expect(formatted.code).toBe(0);
      expect(formatted.stderr).toBe('');
      expect(readFileSync(ntFile, 'utf8')).toBe(
        '/// Greets someone.\non start(args) {\n  name = "Guest"\n  say(`Hello ${name}`)\n}\n',
      );
      expect(readFileSync(talkFile, 'utf8')).toBe(
        'on go\n  put 1 into x\nend go\n',
      );

      // Idempotent under --check.
      const checkAfter = runCli(['fmt', '--check', ntFile, talkFile]);
      expect(checkAfter.code).toBe(0);
      expect(checkAfter.stderr).toBe('');

      // Stdin formatting with --syntax compact and --stdin-filename foo.nt.
      const stdinInput = "on start(args){\n  x='ok'\n}\n";
      const bySyntax = Bun.spawnSync(
        [process.execPath, main, 'fmt', '--syntax', 'compact', '-'],
        { stdin: new TextEncoder().encode(stdinInput) },
      );
      expect(bySyntax.exitCode).toBe(0);
      expect(bySyntax.stdout.toString()).toBe(
        'on start(args) {\n  x = "ok"\n}\n',
      );
      const byName = Bun.spawnSync(
        [process.execPath, main, 'fmt', '--stdin-filename', 'draft.nt', '-'],
        { stdin: new TextEncoder().encode(stdinInput) },
      );
      expect(byName.exitCode).toBe(0);
      expect(byName.stdout.toString()).toBe(
        'on start(args) {\n  x = "ok"\n}\n',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('northtalk test ignores .nt source files so no duplicate Scripts are discovered alongside .talk tests', () => {
    const dir = mkdtempSync(join(tmpdir(), 'northtalk-test-nt-'));
    try {
      // A normal `.talk` Script + Test Script, plus a sibling `.nt` file with the same stem.
      writeFileSync(
        join(dir, 'greeter.talk'),
        'on greet who\n  return "Hello " & who\nend greet\n',
      );
      writeFileSync(
        join(dir, 'greeter.nt'),
        'on greet(who) {\n  return `Hello ${who}`\n}\n',
      );
      writeFileSync(
        join(dir, 'greeter.test.talk'),
        [
          'use assertEqual from test',
          '',
          'on testGreet',
          '  send greet with "Alex" to greeter into reply and wait',
          '  assertEqual(reply, "Hello Alex")',
          'end testGreet',
          '',
        ].join('\n'),
      );

      const res = runCli(['test', dir]);
      expect(res.code).toBe(0);
      expect(res.stderr).toBe('');
      expect(res.stdout).toContain('1 passed, 0 failed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
