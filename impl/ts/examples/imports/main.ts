// The Bun contact import Example Host: an outer Script chooses how to
// recover from failures in a Library several calls down, with Recovery
// Offers. It is an embedding example, not a product.
//
//   bun impl/ts/examples/imports/main.ts            plays the scenario
//   bun impl/ts/examples/imports/main.ts record [dir]
//   bun impl/ts/examples/imports/main.ts manifest
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { hostManifest } from './host';
import { record, runScenario } from './scenario';

if (import.meta.main) {
  const command = process.argv[2];
  if (command === undefined) {
    const { results, saved } = await runScenario();
    for (const result of results) {
      console.log(result);
    }
    console.log(`saved: ${saved.join(', ')}`);
  } else if (command === 'record') {
    const dir =
      process.argv[3] ??
      fileURLToPath(
        new URL(
          '../../../../corpus/examples/imports-contacts',
          import.meta.url,
        ),
      );
    await record(dir);
  } else if (command === 'manifest') {
    writeFileSync(
      fileURLToPath(new URL('imports.talk-manifest.json', import.meta.url)),
      hostManifest(),
    );
  } else {
    console.error('usage: main.ts [record [dir] | manifest]');
    process.exit(2);
  }
}
