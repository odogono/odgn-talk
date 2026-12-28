# NorthTalk Compact Tooling Evidence (Milestone 6)

This report records the tooling verification, measured performance, representative port status, diagnostic gaps, and stability/loading constraints for NorthTalk Compact (`.nt`) against [#2670](https://github.com/odogono/odgn-talk/issues/2670).

## Implemented Tooling Surface (on Milestone 1 Transpiler Base)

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

## Port Evidence and Milestone 2–5 Blockers

Final end-to-end validation of the four representative ports requires Milestones 2–5 ([#2666](https://github.com/odogono/odgn-talk/issues/2666)–[#2669](https://github.com/odogono/odgn-talk/issues/2669)):

| Port | Current status | Blocking milestones / constructs |
| --- | --- | --- |
| **Folio interactive Script** | **Verified on Milestone 1** ([compact.test.ts](../creative/tests/compact.test.ts)) — button `on click()`, `state`, `fn`, Host Object property read (`me.label`), dynamic zero-based indexing, breakpoints, step-in/step-over, hidden synthetic temporaries, Compact watches, Punch In live reload, and runtime error line mapping. | Full Folio scripts that mutate Host Object properties (`set me.label = ...`) or send messages (`send`) wait on #2666 / #2667. |
| **Property tests** (`examples/property-tests/basket.test.talk`) | **Deferred to #2666 / #2667** | Needs `for` loops, `if`/ternary expressions (#2666), `use` imports, and `ask test` (#2667). |
| **HTTP example** (`examples/http/hello.talk`) | **Deferred to #2666 / #2667** | Needs `if`/`else` (#2666), `ask http.serve`, `wait`, and labelled/effect calls (#2667). |
| **Webhook rules** (`impl/ts/examples/webhooks/rules.talk`) | **Deferred to #2666–#2669** | Needs `if`, `match`, `use`, `shape`, `send`/`ask`, and recovery/concurrency constructs (#2666–#2669). |

## Remaining Diagnostic Gaps and Stability Constraints

1. **Compact-specific lints and signature help:** Core semantic and load diagnostics map accurately to authored `.nt` spans, and `reserved public name` offers an LSP quick fix. Traditional `.talk` idiom lints are intentionally suppressed on transpiled `.talk` output so synthetic temporaries and lowered forms do not generate spurious `.talk` advice; Compact-native lints and `textDocument/signatureHelp` / `callHierarchy` remain follow-up work once Milestones 2–5 settle the full grammar (also documented in [`tooling/stack/README.md`](../stack/README.md#language-server)).
2. **Malformed-draft recovery:** The LSP falls back to a read-only line/token scanner when `parse()` fails so completion (including manifest objects and grant operations), hover, and go-to-definition stay responsive while typing, while rename is withheld until the document parses cleanly. Full error-recovering Compact CST parsing would improve nested scope precision in half-written blocks.
3. **Saved-session identity, replay maps, and direct Host loading:** Because the Cores still load generated `.talk` text, a saved session pins the exact generated `.talk` bytes and `CompactSourceMap` produced by the transpiler version (`TRANSPILER_VERSION`) and manifest used at load time. Changing emitter formatting changes the Core's source digest, while comment-only edits to `.nt` leave the generated `.talk` bytes identical even though authored line numbers shift — so Hosts that restore saved sessions MUST persist the authored `.nt` text and serialized `CompactSourceMap` alongside the Core save rather than re-transpiling a modified file on disk. Programmatic `ReplayDebugger` accepts `sourceMaps` for `.nt` replay; CLI `northtalk debug --trace` does not yet read a sidecar `CompactSourceMap`. Go and Zig Hosts remain `.talk`-only and consume precompiled `.talk` output; native `.nt` loading in the Cores remains deferred pending full Milestone 2–5 overhead measurements.
