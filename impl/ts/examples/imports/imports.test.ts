import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { readDisplay } from '../../src/index';
import { ContactTable, createImportHost, hostManifest } from './host';
import { caseFiles, mixedRows, runScenario } from './scenario';

test('the committed Host Manifest matches the Host', () => {
  // Regenerate with `bun impl/ts/examples/imports/main.ts manifest` after
  // changing the Capability declaration in host.ts.
  const committed = readFileSync(
    new URL('imports.talk-manifest.json', import.meta.url),
    'utf8',
  );
  expect(committed).toBe(hostManifest());
});

test('imports on the real Clock, waiting between retries', async () => {
  const table = new ContactTable();
  const host = createImportHost({ table });
  table.failNext(2, 'di@example.org');
  const started = Date.now();
  const result = await host
    .import(readDisplay(mixedRows))
    .finally(() => host.close());
  // The two waits are 100 ms and 200 ms, both inside the Library.
  expect(Date.now() - started).toBeGreaterThanOrEqual(300);
  expect(result.toString()).toBe(
    '{saved: ["ada@example.org", "bo@example.org", "di@example.org"], skipped: [3, 5], stopped: false, retries: 2}',
  );
  expect(table.rows.get('bo@example.org')?.toString()).toBe(
    '{name: "Bo", email: "bo@example.org", tier: "standard"}',
  );
});

describe('the recorded scenario', () => {
  // Rerecord with `bun impl/ts/examples/imports/main.ts record` after
  // changing the Host, the Script or the Library, then bless the case.
  test('matches the committed Trace Case', async () => {
    const files = await caseFiles();
    for (const [file, content] of Object.entries(files)) {
      const committed = readFileSync(
        new URL(
          `../../../../corpus/examples/imports-contacts/${file}`,
          import.meta.url,
        ),
        'utf8',
      );
      expect(content).toBe(committed);
    }
  });

  test('the Script chooses every recovery, and the Library carries it out', async () => {
    const { results, saved } = await runScenario();
    expect(results).toEqual([
      '{saved: ["ada@example.org", "bo@example.org", "di@example.org"], skipped: [3, 5], stopped: false, retries: 2}',
      '{saved: [], skipped: [], stopped: true, retries: 3}',
    ]);
    expect(saved).toEqual([
      'ada@example.org',
      'bo@example.org',
      'di@example.org',
    ]);
  });
});
