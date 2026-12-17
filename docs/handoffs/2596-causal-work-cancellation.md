# Causal Work cancellation for [#2596](https://github.com/odogono/odgn-talk/issues/2596)

- **Required base** is the commit introducing this handoff on `docs/grill-issue-2596` or its merged successor. Read [embedding](../../spec/09-embedding.md#causal-work-cancellation), the [normative contract](../../spec/embedding/causal-work-cancellation.md), [scheduling](../../spec/05-handlers-messages-and-scheduling.md#work-and-turns), [cancellation](../../spec/06-errors-and-limits.md#cancellation-and-stop), [saving](../../spec/10-save-and-restore.md#saving) and [conformance](../../spec/11-the-trace-and-conformance.md#causal-work-cancellation-conformance-scenarios) together.
- **Implemented in** this change are the specification, glossary, [ADR 0210](../adr/0210-cancelling-causal-work-between-pumps.md) and required scenarios. No runtime support is claimed.
- **Remaining work** covers both Cores, all bindings, executable catalogues, tests and releases below. Keep the issue open through downstream verification.
- **Approval still needed** for the first human review of future Trace expectations and the new Report vector in [the shared frames](../../impl/testdata/envelope-frames.json). No new expectations or vectors have been produced. Record exact paths and review links when they exist. Follow the [corpus workflow](../../corpus/README.md#checking).

## Activation

As for [Target Retirement](2573-target-retirement.md), land the checked
interfaces and shared save format with the consumers that must agree.
Follow the [Spec change-impact guide](../agents/spec-changes.md).

1. Implement selection, settlement, readiness and deadlines in TS and Zig.
   Update `spec/embedding/talk.ts`, `spec/embedding/talk.go` and
   `impl/zig/include/talk.h` with the native TS, WASM, Go, C and Elixir
   implementations. Cover manual and automatic driving. Verify that a
   released Elixir observation stays released.
2. Activate save format 8 in `spec/data/save-format.toml` with both readers
   and writers, validation, State Fingerprint, tooling decoder and the
   Elixir save-format check. Update [chapter 10](../../spec/10-save-and-restore.md#restoring)
   in the same change. Readers accept versions 1–8, applying the
   [legacy ancestry rules](../../spec/embedding/causal-work-cancellation.md#save-and-restore)
   to versions 1–7. Writers emit version 8 even after restoring an older
   save. Include Broadcast ancestry in the State Fingerprint and exclude
   the recorded input prefix.
3. Add `unknown broadcast ancestry` to `spec/data/host-errors.toml` and
   all binding error types. Add the worker and Broadcast output to
   `spec/data/corpus.toml`, Trace writers, readers, replay and Session
   recording. Add `broadcast cancelled` to `spec/data/envelope.toml`,
   all four codecs and the shared vectors. Verify dependencies, refusal
   before mutation and abandonment timing on the reactor.
4. Regenerate the Spec, lints, Go, Zig and envelope tables. Run API
   comparisons, public binding tests, the [required scenarios](../../spec/11-the-trace-and-conformance.md#causal-work-cancellation-conformance-scenarios)
   and cross-Core replay. Keep new cases under `corpus/cancellation/`
   and `corpus/save-restore/` Unblessed until first human review. Reconcile
   generated tables with the normative extensions and remove staging notices.

## Release identification

For [ECS #69](https://github.com/odogono/odgn-ecs/issues/69), record the
first supporting native and WASM `@northtalk/ts`, Zig reactor and C header,
`northtalk.org/go` and `north_talk` releases here when verified. Record the
reactor tag and SHA-256 pinned by Go and Elixir. A WASM Host needs a supporting
binding and reactor together. Check all three [negotiated features](../../spec/embedding/causal-work-cancellation.md#message-layer)
before relying on cancellation. No minimum supporting version is known yet.
