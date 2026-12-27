import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  verifyLspStdio,
  verifyLspInvalidConfiguration,
} from './lsp-integration';
import { coreVersions } from '@northtalk/ts';
import { writeProjectFile } from '@northtalk/creative/project-file';
import { createTetrisProject } from '../../creative/src/examples/tetris';
import {
  verifyCompactCli,
  verifyHttpExample,
  verifyRunnerPeers,
  verifyRunnerWebSockets,
  verifyScriptRunner,
} from './run-integration';
import { verifyPeerRouter } from '../../../impl/ts/tests/peer-router-scenario';
import { verifyMessagePortLinks } from '../../../impl/ts/tests/peer-port-scenario';
import { verifyWebSocketLinks } from '../../../impl/ts/tests/peer-websocket-scenario';

// Node 22/24 warn about the bundled node:sqlite import. Child processes
// still check CLI stderr and retain runtime warnings of other types.
process.env['NODE_OPTIONS'] = [
  process.env['NODE_OPTIONS'],
  '--disable-warning=ExperimentalWarning',
]
  .filter(Boolean)
  .join(' ');

const directory = mkdtempSync(join(tmpdir(), 'northtalk-node-'));
const main = fileURLToPath(new URL('./main.js', import.meta.url));
try {
  const file = join(directory, 'demo.talk');
  writeFileSync(file, 'on demo\nput {length: 1} into x\nend');
  const linted = spawnSync(process.execPath, [main, 'lint', file], {
    encoding: 'utf8',
  });
  assert.equal(linted.status, 0, linted.stderr);
  assert.match(linted.stdout, /warning \[key-shadows-property]/);
  // A Folio Project's Test Scripts run headless under Node too.
  const folio = join(directory, 'tetris.folio');
  writeFileSync(
    folio,
    await writeProjectFile((await createTetrisProject()).project, new Map()),
  );
  const folioTests = spawnSync(process.execPath, [main, 'test', folio], {
    encoding: 'utf8',
  });
  assert.equal(folioTests.status, 0, folioTests.stdout + folioTests.stderr);
  assert.match(folioTests.stdout, /3 passed, 0 failed\n$/u);
  // Property Tests draw the same values and reduce alike under Node.
  const bugged = join(directory, 'bugged');
  cpSync('../../examples/property-tests', bugged, { recursive: true });
  cpSync(
    'tests/fixtures/property-tests/basket.talk',
    join(bugged, 'basket.talk'),
  );
  const property = spawnSync(process.execPath, [main, 'test', bugged], {
    encoding: 'utf8',
  });
  assert.equal(property.status, 1, property.stderr);
  assert.match(
    property.stdout,
    / {2}drew 1: \[\{price: 1, quantity: 1\}, \{price: 11, quantity: 5\}\]\n/u,
  );
  const manifest = join(directory, 'host.talk-manifest.json');
  writeFileSync(
    manifest,
    JSON.stringify({
      kind: 'demo',
      version: '1',
      language: coreVersions.language,
      grants: [],
      libraries: [],
      messages: [],
      objects: [],
      objectKinds: [],
    }),
  );
  const withManifest = spawnSync(
    process.execPath,
    [main, 'lint', '--manifest', manifest, file],
    { encoding: 'utf8' },
  );
  assert.equal(withManifest.status, 0, withManifest.stderr);
  assert.match(withManifest.stdout, /hint \[unknown-message]/);
  assert.doesNotMatch(linted.stdout, /unknown-message/);
  writeFileSync(
    file,
    'on demo\nput + into x\nput {length: 1} into x\nend demo',
  );
  const malformed = spawnSync(process.execPath, [main, 'lint', file], {
    encoding: 'utf8',
  });
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /unexpected token/);
  assert.match(malformed.stdout, /key-shadows-property/);
  process.stdout.write('Node CLI lint: advice and syntax recovery passed\n');
} finally {
  rmSync(directory, { recursive: true, force: true });
}

await verifyLspStdio(
  process.execPath,
  main,
  fileURLToPath(new URL('../tests/fixtures/lsp', import.meta.url)),
);
process.stdout.write('Node CLI LSP: fixture workspace passed\n');

await verifyLspInvalidConfiguration(process.execPath, main);

verifyScriptRunner(process.execPath, main);
process.stdout.write(
  'Node CLI run: start args, exit codes, timers and reads passed\n',
);
verifyCompactCli(process.execPath, main);
process.stdout.write(
  'Node CLI compact: .nt Script Runner and transpile passed\n',
);
await verifyHttpExample(
  process.execPath,
  main,
  fileURLToPath(new URL('../../../examples/http/hello.talk', import.meta.url)),
);
process.stdout.write('Node CLI run: HTTP example served until SIGINT\n');
await verifyPeerRouter();
process.stdout.write(
  'Node peer router: in-memory links carried Remote Sends\n',
);
await verifyMessagePortLinks();
process.stdout.write(
  'Node peer router: a MessageChannel carried Remote Sends\n',
);
await verifyRunnerPeers([process.execPath, main]);
process.stdout.write(
  'Node CLI run: Runners carried Remote Sends over TLS and loopback TCP\n',
);
await verifyWebSocketLinks();
process.stdout.write('Node peer router: WebSockets proved both keys\n');
await verifyRunnerWebSockets([process.execPath, main]);
process.stdout.write(
  'Node CLI run: browser Hosts reached --listen ws:// over WebSockets\n',
);
