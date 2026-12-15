// Runs every runnable example in docs/guides/*.md through the Script Runner.
// Blocks without `--> ` lines are Host/Grant snippets checked by grammar:check
// and machine:check.
import { expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { registerDocExamples } from './doc-examples';

const guidesDir = resolve(import.meta.dir, '../../../docs/guides');
const guides = readdirSync(guidesDir)
  .filter(name => name.endsWith('.md'))
  .sort();

test('docs/guides has guide pages', () => {
  expect(guides.length).toBeGreaterThan(0);
});

for (const name of guides) {
  registerDocExamples({
    file: join(guidesDir, name),
    label: `docs/guides/${name}`,
    onlyMarked: true,
    tempPrefix: 'northtalk-guides-',
  });
}
