# `@northtalk/compact`

Browser-compatible TypeScript transpiler from **NorthTalk Compact** (`.nt`) to
ordinary NorthTalk (`.talk`). The package keeps all file, terminal and
platform APIs outside its boundary; the [`northtalk` CLI](../cli/README.md)
owns file I/O and Script Runner integration.

See the [design proposal](../../docs/design/northtalk-compact.md), the
[Compact grammar sketch](GRAMMAR.md), the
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

## Milestone 1 scope and limitations

Milestone 1 delivers the transpiler foundation, source maps and CLI integration:

- **Supported:** `//` line comments, `/* … */` block comments, `///`
  declaration doc comments (emitted as `--|`), top-level `on`, `fn`, `state`
  and `const` declarations, string literals (`'…'`, `"…"` with escapes,
  `` `…${…}…` `` interpolation with `\${` escaping, `"""…"""` raw fenced text),
  numeric literals with exact decimal spellings and [Units](../../spec/01-lexical-structure.md#units),
  lists, maps (including shorthand `{name}`), unary/binary expressions,
  zero-based bracket reads `target[index]`, member reads `a.b` and `a?.b`,
  function calls, `say(...)`, assignments (`=`, `+=`, `-=`, `*=`, `/=`),
  `return` and `throw`.
- **Bracket-read scope and limits:** `target[index]` supports `list`, `text`
  (Unicode Characters), `bytes`, `map` (text keys), `range`, and `path`
  receivers via static lowering when the receiver kind is known and runtime
  kind dispatch otherwise, preserving left-to-right operand evaluation order.
  Milestone 1 rejects dynamic or effectful bracket reads that require hoisting
  in two positions: top-level `state`/`const` initialisers and the right-hand
  side of short-circuit operators (`??`, `&&`, `||`) — for example
  `x ?? args[idx()]` and `const first = xs[i]` fail translation with
  `unsupported syntax` until Milestone 2 lowers short-circuit hoisting to
  conditional statements. Static reads (`args[0]`, `"fast,pan"[0]`,
  `{foo: 2}["foo"]`) and pure name-indexed reads (`x ?? args[i]`) are allowed.
- **Explicitly rejected (later milestones):** branches (`if`/`else`), loops
  (`for`, `while`, `until`, `repeat`, `loop`), slices (`a[0:2]`), chunk
  selectors (`x[word 0]`), pattern matching (`match`, `let`), lambdas (`=>`),
  ternaries (`?:`), imports (`use`), `shape`, `private`, `send`, `ask`, `tell`,
  `wait`, `call`, `set`, `append`, `prepend`, `delete`, `try`/`catch`/`recover`,
  comprehensions and path/text/binary patterns.
- **Tooling integrations (Milestone 6 foundation):**
  - Formatter: `formatCompact` in `@northtalk/compact`, `formatSource` in `@northtalk/tooling/format`, and `northtalk fmt [--check] [--syntax compact | --stdin-filename <file.nt>] <file.nt | ->`.
  - Highlighting: `northtalkCompact()` / `northtalkCompactLanguage` in `@northtalk/editor`, plus `northtalk-compact` language and generated TextMate grammar in `tooling/vscode`.
  - LSP: Compact diagnostics, completion, hover, definition, references, formatting, rename, reserved-name quick fixes, mixed `.nt`/`.talk` Libraries, and UTF-16 Unicode coordinate conversion in `@northtalk/tooling/lsp` and `northtalk lsp`.
  - Debugger: source-mapped breakpoints, stepping, stack frames, frame-scoped Compact watches (`transpileExpression` + `frameLocalRenames`), hidden synthetic temporaries (`syntheticLocals` / `localRenames` / `bodyLocalRenames`), Fix-and-Continue reload, `ReplayDebugger` `sourceMaps`, saved-session pairing (Hosts must persist the authored `.nt` source and `CompactSourceMap` alongside a Core save because comment-only edits keep generated `.talk` bytes identical while shifting authored lines), and raw Trace preservation in `@northtalk/tooling/debug`, `@northtalk/tooling/compact-debug`, and `northtalk debug`.
  - Folio: per-source persisted `scriptSyntax` / `syntax` (format 13, including Groups), Code Browser selector, and source-mapped Play/Debug/Test Runner integration in `tooling/creative`.
- **Safety bounds:** input byte size, token count, nesting depth, AST node
  count, output byte size and output expansion ratio are bounded before runtime
  Fuel is available. User expressions are never evaluated during translation.

## Commands

```sh
bun run --cwd tooling/compact test
bun run --cwd tooling/compact typecheck
bun run --cwd tooling/compact build
```
