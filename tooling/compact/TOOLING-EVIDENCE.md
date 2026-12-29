# NorthTalk Compact Tooling Evidence (Milestone 6)

This report records the tooling verification, measured performance, representative port status, diagnostic gaps, and stability/loading constraints for NorthTalk Compact (`.nt`) against [#2670](https://github.com/odogono/odgn-talk/issues/2670).

## Implemented Tooling Surface (Milestones 1–5 Complete)

| Surface | Entry points | Status |
| --- | --- | --- |
| Formatter | `formatCompact` ([format.ts](src/format.ts)), `formatSource` ([format.ts](../stack/src/format.ts)), `northtalk fmt` ([format.ts](../cli/src/format.ts)) | Preserves `//`, `/* … */`, and `///` docs; enforces 2-space indent, same-line braces, LF newline termination, double quotes, and single-line vs multi-line comma conventions; idempotent. |
| Browser Editor | `northtalkCompactLanguage` / `northtalkCompact()` ([compact-language.ts](../editor/src/compact-language.ts), [index.ts](../editor/src/index.ts)), `.nt` dispatch in `northtalkEditor` ([editor.ts](../editor/src/editor.ts)) | CodeMirror 6 highlighting and `//` / `/* … */` comment toggling; zero extra runtime dependencies for `@northtalk/editor`. |
| VS Code / Cursor Extension | `northtalk-compact` language & generated grammar ([grammar.ts](../vscode/tools/grammar.ts), [northtalk-compact.tmLanguage.json](../vscode/syntaxes/northtalk-compact.tmLanguage.json), [extension.ts](../vscode/src/extension.ts)) | Highlights `.nt` files and activates `northtalk lsp` on `.nt`. |
| LSP | `analyzeCompactSource` & Compact LSP handlers ([compact.ts](../stack/src/lsp/compact.ts), [workspace.ts](../stack/src/lsp/workspace.ts), [lsp.ts](../stack/src/lsp.ts), [cli/lsp.ts](../cli/src/lsp.ts)) | Diagnostics, completion, hover, definition, references, formatting, rename, quick-fix for `reserved public name`, malformed-draft resilience, mixed `.nt`/`.talk` Libraries, and Unicode scalar ↔ UTF-16 conversion. |
| Live & Replay Debugger | `LiveDebugger`, `ReplayDebugger` ([debug.ts](../stack/src/debug.ts)), shared browser-safe helpers ([compact-debug.ts](../stack/src/compact-debug.ts)), `northtalk debug` ([cli/debug.ts](../cli/src/debug.ts)) | Maps breakpoints, stepping (skipping synthetic/same-line hoisted statements), stack frames, frame-scoped Compact watches (`transpileExpression` + `frameLocalRenames`), load/reload diagnostics, and runtime errors to authored `.nt` spans; hides synthetic `_nt_*` temporaries while restoring renamed reserved locals; pairs source + map across Fix-and-Continue reload, `ReplayDebugger(..., sourceMaps)`, and saved sessions; preserves raw Trace locations. |
| Folio | `prepareFolioSource` ([compact.ts](../creative/src/compact.ts)), `scriptSyntax`/`syntax` persistence (format 13, including Groups) ([model.ts](../creative/src/model.ts), [project-file.ts](../creative/src/project-file.ts), [group.ts](../creative/src/elements/group.ts)), Code Browser selector ([scripts.ts](../creative/src/scripts.ts)), `PlaySession`/`PlayHost`/`TestRunner` ([play.ts](../creative/src/play.ts), [play-host.ts](../creative/src/play-host.ts), [test-runner.ts](../creative/src/test-runner.ts)) | Persists per-source syntax in `.folio` format 13 files without altering default `.talk` fingerprints, retains authored `.nt` text across save/reopen, exercises real Host Objects and events (`on click`, `me.label`, Punch In with candidate diagnostic mapping), maps Compact test-runner lines/columns, and steps/watches through the shared browser-safe debug helpers without bundling LSP into `play.worker.js`. |

## Measured Tooling Latency

Measured locally on 2026-12-28 (PR [#2678](https://github.com/odogono/odgn-talk/pull/2678), commit `0dda82012`) with Bun 1.4.5 on a representative 16-line `.nt` Script with `state`, `const`, `fn`, `on`, `///` doc comments, reserved local rename (`add`), and dynamic hoisted indexing (`tags[pickIndex()]`):

| Operation | Measured Mean |
| --- | ---: |
| `formatCompact(source)` | 0.183 ms |
| `transpile(source)` | 0.290 ms |
| `mapGeneratedPosition(map, line, col)` | 0.517 µs |
| Cold `analyzeWorkspace` (transpile + Core check + load) | 13.91 ms |

Bundle impact:

- `@northtalk/compact` browser bundle: `154.93 KB` (zero Node, Bun, filesystem, or DOM APIs).
- Folio `play.worker.js` stays isolated from `lsp.ts` and `lsp/features.ts` (verified by `tooling/creative/tests/build.test.ts`).

## Port Evidence (Milestones 1–5 Complete)

All four representative ports are verified locally on 2026-12-28 on both
`@northtalk/ts` and `@northtalk/ts/wasm`:

| Port | Current status | Blocking milestones / constructs |
| --- | --- | --- |
| **Folio interactive Script** | **Verified on Milestones 1–5** — Folio `PlayHost` tests in [compact.test.ts](../creative/tests/compact.test.ts) exercise button `on click()`, `state`, `fn`, `me.label` reads and `set me.label = ...` writes, `send` between Folio elements, dynamic zero-based indexing, breakpoints, step-in/step-over, hidden synthetic temporaries, Compact watches, Punch In live reload, and runtime error line mapping; nested/indexed Host Object writes (`set panel.children[i].label = ...`), `[element ...]` references, `the target`, `wait for`, and `deciding`/`veto` are verified in dual-Core fixtures ([milestone3.test.ts](tests/milestone3.test.ts), [milestone5.test.ts](tests/milestone5.test.ts)). | None. |
| **Property tests** (`examples/property-tests/basket.test.talk`) | **Verified on Milestone 3** ([milestone3.test.ts](tests/milestone3.test.ts)) — ported `basket.nt` + `basket.test.nt` using `use`, `for`, `if`/ternary, `wait send`, and `ask harness.draw(...)`, verified with `runTrials` and `Draws.replay` against handwritten `basket.talk` + `basket.test.talk` on both TS and Zig WASM Cores. | None. |
| **HTTP example** (`examples/http/hello.talk`) | **Verified on Milestone 3** ([milestone3.test.ts](tests/milestone3.test.ts)) — ported `hello.nt` using `use`, `if`/`else`, `wait ask http.serve`, `ask http.respond`, and `say(...)`, exercising server start and scripted request handling with exact TS and Zig WASM parity against `examples/http/hello.talk`. | None. |
| **Webhook rules** (`impl/ts/examples/webhooks/rules.talk`) | **Verified on Milestone 5** ([milestone5.test.ts](tests/milestone5.test.ts)) — ported `rules.nt` using `webhooks.talk-manifest.json`, `loop`, `try`/`catch`, `wait ask outbound.post`, and `wait 1 s`, replaying all 6 scenario steps (ignored, 202, 500 rejection, refused + 1 s retry + 200, 2 s `maxPendingMs` timeout abort, client cancel abort) on both TS and Zig WASM Cores with zero Fuel (`1167` vs `1175`), alloc (`1585`), or retained state (`104`) regressions. | None. |

## Remaining Diagnostic Gaps and Stability Constraints

1. **Compact-specific lints and signature help:** Core semantic and load diagnostics map accurately to authored `.nt` spans, and `reserved public name` offers an LSP quick fix. Traditional `.talk` idiom lints are intentionally suppressed on transpiled `.talk` output so synthetic temporaries and lowered forms do not generate spurious `.talk` advice; Compact-native lints and `textDocument/signatureHelp` / `callHierarchy` remain follow-up work now that Milestones 1–5 cover the full grammar (also documented in [`tooling/stack/README.md`](../stack/README.md#language-server)).
2. **Malformed-draft recovery:** The LSP falls back to a read-only line/token scanner when `parse()` fails so completion (including manifest objects and grant operations), hover, and go-to-definition stay responsive while typing, while rename is withheld until the document parses cleanly. Full error-recovering Compact CST parsing would improve nested scope precision in half-written blocks.
3. **Saved-session identity, replay maps, and direct Host loading:** Because the Cores still load generated `.talk` text, a saved session pins the exact generated `.talk` bytes and `CompactSourceMap` produced by the transpiler version (`TRANSPILER_VERSION`) and manifest used at load time. Changing emitter formatting changes the Core's source digest, while comment-only edits to `.nt` leave the generated `.talk` bytes identical even though authored line numbers shift — so Hosts that restore saved sessions MUST persist the authored `.nt` text and serialized `CompactSourceMap` alongside the Core save rather than re-transpiling a modified file on disk. Programmatic `ReplayDebugger` accepts `sourceMaps` for `.nt` replay; CLI `northtalk debug --trace` does not yet read a sidecar `CompactSourceMap`. Go and Zig Hosts remain `.talk`-only and consume precompiled `.talk` output; native `.nt` loading in the Cores remains deferred because Milestones 1–5 transpilation met all measured Fuel, allocation, and retained-state budgets (see the webhook port above).
