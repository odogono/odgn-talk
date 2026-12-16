# Target Holds specification handoff for [#2563](https://github.com/odogono/odgn-talk/issues/2563)

- **Required base** is the commit introducing this handoff on `docs/grill-issue-2563` or its merged successor. ADR 0206 alone lacks the [normative contract](../../spec/embedding/target-holds.md). Use [scheduling](../../spec/05-handlers-messages-and-scheduling.md#work-and-turns), [cancellation](../../spec/06-errors-and-limits.md#cancellation-and-stop), [embedding](../../spec/09-embedding.md#target-holds), [saving](../../spec/10-save-and-restore.md#saving) and [conformance](../../spec/11-the-trace-and-conformance.md#target-hold-conformance-scenarios) together.
- **Implemented in** this change are the specification and [ADR 0206](../adr/0206-cancelling-work-by-target-skips-script-cleanup.md). No runtime release is claimed.
- **Remaining work** includes both Cores, bindings, executable catalogues, generated consumers, tests and release identification below.
- **Approval still needed** for the first blessing of future corpus expectations. No expectation files exist for this feature yet. Follow the [corpus workflow](../../corpus/README.md#checking).

## Activation

The API comparisons require declarations to match working bindings. The save
version is shared by readers, writers and tooling. Activate these changes with
their consumers so that intermediate packages cannot advertise partial support.

1. Implement the scheduling, disposition, observation, settlement and accounting
   rules in TS and Zig. Apply the [Group declarations](../../spec/embedding/target-holds.md#group-calls)
   and inspection fields in `spec/embedding/talk.ts`, `spec/embedding/talk.go`
   and `impl/zig/include/talk.h` with their respective implementations.
   Exercise callback admission in native TS, WASM, Go, C and Elixir.
2. Activate [save version 6](../../spec/embedding/target-holds.md#save-and-restore)
   in `spec/data/save-format.toml` with both readers and writers, validation,
   fingerprinting, tooling decoder and Elixir artifact pin. Keep compatibility
   tests for versions 1–5. Regenerate the Spec and lints.
3. Activate the [Trace records](../../spec/embedding/target-holds.md#trace-and-replay)
   in `spec/data/corpus.toml` with writers, replay, debugging and Session recording.
   Regenerate the Spec, Go and Zig tables. Extend the inspection view in
   `spec/data/envelope.toml` and its generated consumers with the Message Layer
   adapters. Verify negotiated and unsupported paths, including open needs.
4. Add the [required cases](../../spec/11-the-trace-and-conformance.md#target-hold-conformance-scenarios)
   under `corpus/cancellation/` and `corpus/save-restore/` with Unblessed headers.
   Run cross-Core replay and public API tests before requesting first review.
   Remove the staging notices once the declarations and generated tables agree.
5. Document first supporting native and WASM TS, Go, Zig reactor/C and Elixir
   releases, including the reactor pinned by each adapter. Verify feature
   negotiation for downstream [ECS #41](https://github.com/odogono/odgn-ecs/issues/41).
