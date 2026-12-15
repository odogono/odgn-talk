// Runs every example in docs/idioms.md through the Script Runner.
import { resolve } from 'node:path';
import { registerDocExamples } from './doc-examples';

registerDocExamples({
  file: resolve(import.meta.dir, '../../../docs/idioms.md'),
  label: 'docs/idioms.md',
  tempPrefix: 'northtalk-idioms-',
});
