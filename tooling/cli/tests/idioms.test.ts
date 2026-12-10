// Runs every example in docs/idioms.md through the Script Runner. A `talk`
// block with an `on start args` line is a whole Script; any other block is a
// Handler body. Its `-->` lines are what it says, in order.
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const main = resolve(import.meta.dir, '../src/main.ts');
const page = readFileSync(
  resolve(import.meta.dir, '../../../docs/idioms.md'),
  'utf8',
);
const blocks = [...page.matchAll(/```talk\n([\S\s]*?)```/g)].map(m => m[1]!);

test('docs/idioms.md has examples', () => {
  expect(blocks.length).toBeGreaterThan(0);
});

blocks.forEach((block, i) => {
  const lines = block.trimEnd().split('\n');
  test(`idioms example ${i + 1}: ${lines[0]}`, () => {
    const expected = lines
      .map(l => l.trimStart())
      .filter(l => l.startsWith('--> '))
      .map(l => l.slice(4));
    const body = lines.filter(l => !l.trimStart().startsWith('--> '));
    const source = body.includes('on start args')
      ? body
      : ['on start args', ...body.map(l => `  ${l}`), 'end start'];
    const directory = mkdtempSync(join(tmpdir(), 'northtalk-idioms-'));
    try {
      const file = join(directory, 'idiom.talk');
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
