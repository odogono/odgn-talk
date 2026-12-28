# `@northtalk/compact`

Browser-compatible TypeScript transpiler from **NorthTalk Compact** (`.nt`) to
ordinary NorthTalk (`.talk`). The package keeps all file, terminal and
platform APIs outside its boundary; the [`northtalk` CLI](../cli/README.md)
owns file I/O and Script Runner integration.

See the [design proposal](../../docs/design/northtalk-compact.md), the
[Compact grammar](GRAMMAR.md), the
[early experiments report](EXPERIMENTS.md), and the
[tooling evidence report](TOOLING-EVIDENCE.md).

## API

```ts
import {
  formatCompact,
  mapGeneratedPosition,
  transpile,
  transpileExpression,
} from '@northtalk/compact';

const formatted = formatCompact(source, { filename: 'hello.nt' });
const result = transpile(source, { filename: 'hello.nt', manifest });
if (result.ok) {
  // Load result.source and retain result.map for diagnostics/runtime positions.
  const mapped = mapGeneratedPosition(result.map, line, col);
} else {
  // Show result.diagnostics at authored positions in hello.nt.
}
```

## Experimental CLI prototype (Milestones 1 + 2)

Milestones 1 and 2 together deliver the first usable experimental Compact subset
through the TS `northtalk` CLI (`northtalk script.nt [args…]` and
`northtalk transpile script.nt [-o script.talk]`):

- **Declarations and bindings:** `//`, `/* … */` and `///` doc comments (`--|`),
  top-level `on`, `fn` (including trailing constant parameter defaults),
  `state` (with or without initialiser) and `const`, implicit body-scoped locals
  starting as `nothing` on entry, and deterministic collision-free local renaming
  (while rejecting reserved public names with suggestions).
- **Expressions and control flow:** exact decimal arithmetic and Units,
  strings (`'…'`, `"…"`, `` `…${…}…` `` with `\${` escaping, `"""…"""` raw
  fences), `nothing`, `??`, `?.`, lists and maps with shorthand and spread
  (`...`), `in`, inclusive ranges (`a..b`), strict-boolean `!` / `&&` / `||`
  and lazy short-circuiting, ternaries (`c ? a : b`), expression and block
  lambdas (`=>`) with per-body capture and hoist scopes, `if` / `else if` /
  `else`, `for` (plain, zero-based paired `for i, x`, map entry `{key, value}`,
  signed `by` steps), `repeat`, `while`, `until`, `loop`, `counting`, `break`,
  `continue`, `return`, `throw`, `say(...)` and bare call statements.
- **Zero-based indexing, slices and value-preserving writes:** zero-based and
  negative subscripts `x[i]`, end-exclusive slices `x[a:b]`, dynamic receiver
  dispatch across `list`, `text` (Unicode grapheme clusters), `bytes`, integer
  `range`, `path` and `map` keys, distinguishing built-in `data.length` from
  key `data["length"]`, left-to-right single evaluation and single atomic root
  update for nested writes (`rows[getRow()][getColumn()] = calculate()`),
  `+=`/`-=`/`*=`/`/=`, `append`, `prepend` (with `...` splice) and `delete`.
- **Diagnostics and source maps:** parse, load and runtime positions map back
  to authored `.nt` 1-based line and Unicode scalar column across tabs, CRLF,
  non-BMP text and synthetic statements. Errors emit no partial output.
- **Tooling integrations (Milestone 6 foundation):**
  - Formatter: `formatCompact` in `@northtalk/compact`, `formatSource` in `@northtalk/tooling/format`, and `northtalk fmt [--check] [--syntax compact | --stdin-filename <file.nt>] <file.nt | ->`.
  - Highlighting: `northtalkCompact()` / `northtalkCompactLanguage` in `@northtalk/editor`, plus `northtalk-compact` language and generated TextMate grammar in `tooling/vscode`.
  - LSP: Compact diagnostics, completion, hover, definition, references, formatting, rename, reserved-name quick fixes, mixed `.nt`/`.talk` Libraries, and UTF-16 Unicode coordinate conversion in `@northtalk/tooling/lsp` and `northtalk lsp`.
  - Debugger: source-mapped breakpoints, stepping, stack frames, frame-scoped Compact watches (`transpileExpression` + `frameLocalRenames`), hidden synthetic temporaries (`syntheticLocals` / `localRenames` / `bodyLocalRenames`), Fix-and-Continue reload, `ReplayDebugger` `sourceMaps`, saved-session pairing (Hosts must persist the authored `.nt` source and `CompactSourceMap` alongside a Core save because comment-only edits keep generated `.talk` bytes identical while shifting authored lines), and raw Trace preservation in `@northtalk/tooling/debug`, `@northtalk/tooling/compact-debug`, and `northtalk debug`.
  - Folio: per-source persisted `scriptSyntax` / `syntax` (format 13, including Groups), Code Browser selector, and source-mapped Play/Debug/Test Runner integration in `tooling/creative`.
- **Explicitly rejected (Milestones 3–5):** semicolons (`;`), slice writes
  (`xs[0:2] = …`, deferred pending specification) and stepped slices, chunk
  selectors (`x[word 0]`), comprehensions, `is` / `as` / `matches`, `use`,
  `shape`, `private`, handler guards (`where`) and modifiers (`queued`,
  `dropping`, `replacing`, `deciding`, `during`), `send`, `ask`, `tell`,
  `wait`, `call`, `set`, `pass`, `veto`, `match`, `let`, and
  `try` / `catch` / `finally` / `offer` / `recover` / `choose`.
- **Safety bounds:** input byte size, token count, nesting depth, AST node
  count, output byte size and output expansion ratio are bounded before runtime
  Fuel is available. User expressions are never evaluated during translation.

## Dual-Core verification and measured overhead

Paired handwritten `.talk` and generated `.nt` fixtures run under identical Host
inputs on both `@northtalk/ts` and `@northtalk/ts/wasm` (the Zig reactor) in
[`tests/dual-core.test.ts`](tests/dual-core.test.ts):

| Fixture | Handwritten Fuel | Generated Fuel | Overhead | TS vs Zig (same generated source) |
| --- | ---: | ---: | ---: | --- |
| `basket` (`48.150` + exact `50.00`) | 190 | 190 | +0 (0.0%) | Exact Trace & Fuel match |
| `lambdas-spreads-and-mutations` | 188 | 188 | +0 (0.0%) | Exact Trace & Fuel match |
| `greeting-and-defaults` | 86 | 98 | +12 (+14.0%) | Exact Trace & Fuel match |
| `loops-counting-snapshots-and-steps` | 441 | 457 | +16 (+3.6%) | Exact Trace & Fuel match |
| `nested-effectful-writes-and-lazy-fallbacks` | 136 | 230 | +94 (+69.1%) | Exact Trace & Fuel match |
| `dynamic-access-and-slices` | 285 | 737 | +452 (+158.6%) | Exact Trace & Fuel match |

Low-budget `fuelPerRun` tests confirm exact TS/Zig Trace and Fuel parity on
Limit Faults while documenting that dynamic indexing/slicing can hit a tight
budget earlier than static handwritten `.talk`. Cross-Core negative testing
also uncovered two pre-existing Zig Core `chunk_get` error-payload divergences
tracked in [#2676](https://github.com/odogono/odgn-talk/issues/2676).

## Commands

```sh
# Build the Zig WASM reactor first to exercise the dual-Core TS/Zig parity tests
# (otherwise `tests/dual-core.test.ts` skips its Zig suite with a stderr warning).
bun run wasm:build
bun run --cwd tooling/compact test
bun run --cwd tooling/compact typecheck
bun run --cwd tooling/compact build
```
