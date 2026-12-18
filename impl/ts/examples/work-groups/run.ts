import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { type Core, createCore } from '../../src/index';
import { createCore as wasmCore } from '../../src/wasm/index';
import { door } from './door';
import { measurements } from './measurements';

const wasm = readFileSync(
  process.env.NORTHTALK_WASM ??
    new URL('../../../../.cache/zig-wasi/bin/talk.wasm', import.meta.url),
);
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
