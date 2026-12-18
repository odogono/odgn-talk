import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { type Core, createCore } from '../../src/index';
import { createCore as wasmCore } from '../../src/wasm/index';
import { artifact } from '../../tests/reactor-artifact';
import { door } from './door';
import { measurements } from './measurements';

const wasm = readFileSync(artifact);
const run = async (core: Core) => [
  ...(await door(core)),
  ...measurements(core),
];
const native = await run(createCore());
const zig = await run(await wasmCore({ wasm }));
assert.deepEqual(zig, native);
process.stdout.write(
  ['TypeScript and Zig/WASM agree', ...native, ''].join('\n'),
);
