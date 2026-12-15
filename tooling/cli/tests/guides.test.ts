// Runs every runnable example in docs/guides/*.md through the Script Runner.
// A `talk` block with at least one `--> ` line is executed: one containing an
// `on start args` line is a whole Script, and any other is wrapped as a
// Handler body. Blocks without `--> ` lines are Host/Grant snippets checked by
// grammar:check and machine:check.
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const main = resolve(import.meta.dir, '../src/main.ts');
const guidesDir = resolve(import.meta.dir, '../../../docs/guides');
const guides = readdirSync(guidesDir)
  .filter(name => name.endsWith('.md'))
  .sort();

test('docs/guides has guide pages', () => {
  expect(guides.length).toBeGreaterThan(0);
});

for (const name of guides) {
  const page = readFileSync(join(guidesDir, name), 'utf8');
  const runnable = [...page.matchAll(/```talk\n([\S\s]*?)```/g)]
    .map(m => m[1]!)
    .filter(block =>
      block
        .trimEnd()
        .split('\n')
        .some(line => line.trimStart().startsWith('--> ')),
    );

  test(`docs/guides/${name} has runnable examples`, () => {
    expect(runnable.length).toBeGreaterThan(0);
  });

  runnable.forEach((block, i) => {
    const lines = block.trimEnd().split('\n');
    test(`docs/guides/${name} example ${i + 1}: ${lines[0]}`, () => {
      const expected = lines
        .map(l => l.trimStart())
        .filter(l => l.startsWith('--> '))
        .map(l => l.slice(4));
      const body = lines.filter(l => !l.trimStart().startsWith('--> '));
      const source = body.includes('on start args')
        ? body
        : ['on start args', ...body.map(l => `  ${l}`), 'end start'];
      const directory = mkdtempSync(join(tmpdir(), 'northtalk-guides-'));
      try {
        const file = join(directory, 'guide.talk');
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
}
