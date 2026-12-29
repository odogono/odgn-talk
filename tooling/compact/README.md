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

## Experimental CLI prototype (Milestones 1–5)

Milestones 1–5 together deliver full NorthTalk language coverage — core
scripting, Libraries, Shapes, messaging, Host Capabilities, pattern matching,
comprehensions, chunks, Paths, Text Patterns, Units, concurrency, structured
error recovery, Message Path dispatch, and binary patterns — through the TS
`northtalk` CLI (`northtalk script.nt [args…]` and
`northtalk transpile script.nt [-o script.talk]`):

- **Declarations, Libraries and visibility:** `//`, `/* … */` and `///` doc
  comments (`--|`), `use { trim as tidy } from text`, public-by-default Library
  exports (`fn`, `const`, `shape`, `on`) with `private` hiding, bidirectional
  mixed `.nt` / `.talk` imports and calls, top-level `on`, `fn` (including
  trailing constant defaults and parameter Shape checks), `state` (with or
  without initialiser) and `const`, implicit body-scoped locals starting as
  `nothing` on entry, and deterministic collision-free local renaming (while
  rejecting reserved public names with suggestions).
- **Shapes, Handler Clauses and patterns:** `shape` declarations (unions `|`,
  optional `?` / `optional`, lists `[T]`, `object Kind`, `quantity of …`,
  open/closed maps `{ k?: T, ... }`, scalar literals, `civil date`), `is` /
  `is not` tests, `fn` parameter Shape checks (`wrong kind`), and `on` Handler
  Clauses with destructuring patterns (`_`, `^pin`, literals, lists, maps,
  `as`), Argument Labels (`move:from:to:`), Clause Shapes, and `where` Guards.
- **Messaging, Host Capabilities and `set`:** `call` / `wait call`, `send` /
  `wait send` (queued self-sends, positional, spread, labelled Selectors),
  `wait <duration>`, `ask` / `wait ask` (both standalone Result Targets that
  update `it` and embedded immediate `ask` expressions that leave `it`
  unchanged), `tell` (fire-and-forget), and `set` on Host Object properties
  including nested and indexed targets.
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
  - LSP: Compact diagnostics, completion, hover, definition, references, formatting, rename, reserved-name quick fixes, Host Manifest propagation, mixed `.nt`/`.talk` Libraries, and UTF-16 Unicode coordinate conversion in `@northtalk/tooling/lsp` and `northtalk lsp`.
  - Debugger: source-mapped breakpoints, stepping, stack frames, frame-scoped Compact watches (`transpileExpression` + `frameLocalRenames`), hidden synthetic temporaries (`syntheticLocals` / `localRenames` / `bodyLocalRenames`), Fix-and-Continue reload, `ReplayDebugger` `sourceMaps`, saved-session pairing (Hosts must persist the authored `.nt` source and `CompactSourceMap` alongside a Core save because comment-only edits keep generated `.talk` bytes identical while shifting authored lines), and raw Trace preservation in `@northtalk/tooling/debug`, `@northtalk/tooling/compact-debug`, and `northtalk debug`.
  - Folio: per-source persisted `scriptSyntax` / `syntax` (format 13, including Groups), Code Browser selector, and source-mapped Play/Debug/Test Runner integration in `tooling/creative`.
- **Pattern matching, comprehensions, chunks, Paths, Text Patterns and Units (Milestone 4):**
  - `match subject [ignoring case] { ... }` (ordered branches, destructuring,
    `where` Guards, aliases, rest, wildcard fallback, `contains`, guard-failure
    binding isolation) and `let pattern = expr`.
  - Filtered list comprehensions (`[e for [i,] b in iter [by step] [if filter]]`,
    safe inside lazy branches) and `collecting <expr> into <name>` on all loop
    forms (`for`, `while`, `until`, `repeat`, `loop`).
  - Zero-based chunk selectors (`report[line 2][word 1]`), chunk slices
    (`sentence[word 1:4]`), `delimited by`, and nested writes (`=`, compound,
    `append`/`prepend`, `delete`, `replace`) with whitespace/delimiter
    preservation, padding, evaluation order, and single atomic root updates.
  - One-based Path Literals (`/users/1/name`, `/`, `/-1`, `/${i}`,
    `/${...rest}`), `at` reads/writes/deletes, Path patterns (`/a/1 is x`),
    and agreement with `pointerPath`.
  - Prototype explicit zero-based search and match-bound helpers
    (`ZERO_BASED_HELPERS_COMPACT`: `findIndex`, `findOffset`, `findLastOffset`,
    `matchSliceBounds`, `matchSlice`) usable as an ordinary Library from both
    `.nt` and `.talk` without modifying `spec/data/stdlib.toml`.
  - Text Patterns (`<...>`, `matches [ignoring case]`, `every match of`,
    `replace [first]` statements and expressions, captures, splices, modifiers),
    attached/spaced Quantities, compound Units (`m/s^2`, `1/s`), and `as`
    conversions (`speed as km/hr`).
- **Concurrency, recovery, Message Path and binary patterns (Milestone 5):**
  - Joins (`wait all`, `wait first`, `wait each` with optional Result Targets
    and single suspension at the closing brace), single- and multi-branch event
    waits (`wait [from sender] for event(pat) [or dur] [where g]`,
    `wait for { ... | after dur => ... }`), and shared timeouts
    (`timeout <dur> { ... }` / `with timeout [of] <dur> { ... }`).
  - Computed sends (`send target.(expr)(args)`), Message Path & fallback
    dispatch (`on any message(msg)`), Handler modifiers (`queued`, `dropping`,
    `replacing`, `deciding`, `during <name>`), Handler-level `finally`, `pass`
    (shorthand and explicit), `veto [expr]`, `tell grant { ... }` blocks, and
    `the target` (read and `set the target.prop = v`).
  - Structured error recovery: `try`, `offer <name>(params)`, `recover [pat] [where g]`
    (`catch ... before unwind`), `choose [offer] <name>[(args)]`, `catch`, and
    `finally`.
  - Binary patterns and builders (`<< ... >>` with integer types, endianness,
    dynamic/pinned/parenthesised byte & bit sizes, `as text`, and `...rest`),
    `[element ...]` Host Object Element References, `can be`, `contains`,
    `begins with`, `ends with`, `comes before`, `comes after`, `not in`, and
    `ignoring case` on comparisons.
  - Complete [`spec/data/grammar.ebnf` Coverage Matrix](GRAMMAR.md#grammar-coverage-matrix-specdatagrammarebnf)
    and verified port of `impl/ts/examples/webhooks/rules.talk`.
- **Explicitly rejected:** semicolons (`;`), non-chunk slice writes
  (`xs[0:2] = …`, deferred pending specification) and stepped slices, labelled
  arguments on function calls (`f(1, to: 2)`), spread arguments outside
  positional `send` (`call h(...xs)`, `f(...xs)`), suspending `wait` inside
  expressions, and bare `pass` outside an `on` handler.
- **Safety bounds:** input byte size, token count, nesting depth, AST node
  count, output byte size and output expansion ratio are bounded before runtime
  Fuel is available. User expressions are never evaluated during translation.

## Host Manifest and mixed-source workflow

Compact uses built-in Standard Capability declarations from
`spec/data/stdlib.toml` (`clock`, `calendar`, `locale`, `timer`, `console`,
`store`, `sqlite`, `user`, `http`, `peer`) to select `ask … for` vs `ask … to`
per ADR 0185. For Host-defined Capabilities, pass a Host Manifest (`kind`,
`version`, `language`, and `grants`) to `transpile(source, { filename, manifest })`:

```ts
import { coreVersions } from '@northtalk/ts';
import { transpile } from '@northtalk/compact';

const manifest = {
  kind: 'northtalk-host-manifest',
  version: '1',
  language: coreVersions.language,
  grants: [
    {
      name: 'api',
      operations: [
        { name: 'status', mode: 'immediate', ask: 'for' },
        { name: 'fetch', mode: 'suspending' },
      ],
    },
  ],
};

const result = transpile(source, { filename: 'client.nt', manifest });
```

- **CLI and Folio manifest scope:** `northtalk transpile --manifest <file>`
  and the LSP propagate a Host Manifest to `transpile`. `northtalk script.nt`,
  `northtalk debug`, and Folio currently pass no manifest to `transpile`, so
  Host-defined Grants outside the Standard Capabilities fail there with
  `unknown operation` unless precompiled with `northtalk transpile --manifest`.

- **Conflict policy:** If a manifest declares a Grant with the same name as a
  Standard Capability, the manifest declaration completely shadows that
  Standard Capability (never merged). Duplicate Grants, duplicate Operations
  within a Grant, or `ask: 'for'` on a `fire-and-forget` Operation fail with
  `invalid manifest`.
- **Diagnostics and Grant enforcement:** Unresolved Grants or Operations fail
  transpilation with `unknown operation` at the authored Operation token.
  Actual Grant possession (`unknown operation` / `missing grant`) is enforced
  by the Core at load time, and the Host maps LoadError locations back via
  `result.map`.
- **Mixed `.nt` / `.talk` Libraries:** Transpile `.nt` Libraries with
  `transpile`, compile them with `core.compileLibrary`, and register them with
  `group.addLibrary` alongside `.talk` Libraries. Both spellings can import and
  call each other without rewriting return values (e.g. 1-based `indexOf`
  positions stay 1-based across boundaries).

## Dual-Core verification and measured overhead

Paired handwritten `.talk` and generated `.nt` fixtures run under identical Host
inputs on both `@northtalk/ts` and `@northtalk/ts/wasm` (the Zig reactor) in
[`tests/dual-core.test.ts`](tests/dual-core.test.ts),
[`tests/milestone3.test.ts`](tests/milestone3.test.ts) (suspending requests
with scripted replies and save/restore while waiting, rejected Grants, nested
Host Object writes, `examples/http/hello.talk`, and
`examples/property-tests/basket.test.talk`), and
[`tests/milestone4.test.ts`](tests/milestone4.test.ts) (`match`/`let`,
comprehensions/`collecting`, chunk padding/slices/nested writes, Paths/Path
patterns, Text Patterns/`replace`, Units/`as`, and prototype zero-based
helpers), and [`tests/milestone5.test.ts`](tests/milestone5.test.ts) (Joins,
event waits, timeouts, computed sends, Message Path/`on any message`/modifiers,
`pass`/`veto`/`tell` blocks/`the target`, structured error recovery, binary
patterns/builders, save/restore across suspension, preemption, limits, and the
mixed-source `impl/ts/examples/webhooks/rules.talk` port):

| Fixture | Handwritten Fuel | Generated Fuel | Overhead | TS vs Zig (same generated source) |
| --- | ---: | ---: | ---: | --- |
| `basket` (`48.150` + exact `50.00`) | 190 | 190 | +0 (0.0%) | Exact Trace & Fuel match |
| `lambdas-spreads-and-mutations` | 188 | 188 | +0 (0.0%) | Exact Trace & Fuel match |
| `greeting-and-defaults` | 86 | 98 | +12 (+14.0%) | Exact Trace & Fuel match |
| `loops-counting-snapshots-and-steps` | 441 | 457 | +16 (+3.6%) | Exact Trace & Fuel match |
| `nested-effectful-writes-and-lazy-fallbacks` | 136 | 230 | +94 (+69.1%) | Exact Trace & Fuel match |
| `dynamic-access-and-slices` | 285 | 737 | +452 (+158.6%) | Exact Trace & Fuel match |
| `chunk-write-padding` (M4) | 105 | 105 | +0 (0.0%) | Exact Trace & Fuel match |
| `paths-access-writes-patterns` (M4) | 173 | 173 | +0 (0.0%) | Exact Trace & Fuel match |
| `text-patterns-and-units` (M4) | 165 | 165 | +0 (0.0%) | Exact Trace & Fuel match |
| `comprehension-and-collecting` (M4) | 206 | 208 | +2 (+1.0%) | Exact Trace & Fuel match |
| `match-and-let` (M4) | 111 | 116 | +5 (+4.5%) | Exact Trace & Fuel match |
| `chunk-slices-and-nested-writes` (M4) | 97 | 159 | +62 (+63.9%) | Exact Trace & Fuel match |
| `webhooks/rules` 6-step scenario (M5) | 1175 | 1167 | -8 (-0.7%) | Exact Trace, Fuel, alloc (1585) & state (104) match |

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
