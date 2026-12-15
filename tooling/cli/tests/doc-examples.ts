// Shared runner for executable `talk` examples in Markdown docs.
// A block containing `on start args` runs as a whole Script; any other block
// is wrapped as a Handler body. Its `--> ` lines are the expected stdout lines.
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const main = resolve(import.meta.dir, '../src/main.ts');

export const registerDocExamples = (options: {
  file: string;
  label: string;
  onlyMarked?: boolean;
  tempPrefix: string;
}): void => {
  const page = readFileSync(options.file, 'utf8');
  const blocks = [...page.matchAll(/```talk\n([\S\s]*?)```/g)]
    .map(m => m[1]!)
    .filter(
      block =>
        !options.onlyMarked ||
        block
          .trimEnd()
          .split('\n')
          .some(line => line.trimStart().startsWith('--> ')),
    );

  test(`${options.label} has runnable examples`, () => {
    expect(blocks.length).toBeGreaterThan(0);
  });

  blocks.forEach((block, i) => {
    const lines = block.trimEnd().split('\n');
    test(`${options.label} example ${i + 1}: ${lines[0]}`, () => {
      const expected = lines
        .map(l => l.trimStart())
        .filter(l => l.startsWith('--> '))
        .map(l => l.slice(4));
      const body = lines.filter(l => !l.trimStart().startsWith('--> '));
      const source = body.includes('on start args')
        ? body
        : ['on start args', ...body.map(l => `  ${l}`), 'end start'];
      const directory = mkdtempSync(join(tmpdir(), options.tempPrefix));
      try {
        const file = join(directory, 'example.talk');
        writeFileSync(file, `${source.join('\n')}\n`);
        const result = spawnSync(process.execPath, [main, file], {
          encoding: 'utf8',
          timeout: 20_000,
        });
        expect({ code: result.status, stderr: result.stderr }).toEqual({
          code: 0,
          stderr: '',
        });
        expect(result.stdout.trimEnd().split('\n')).toEqual(expected);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  });
};
