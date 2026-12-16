# Target Retirement for [#2573](https://github.com/odogono/odgn-talk/issues/2573)

The [specification](../../spec/embedding/target-retirement.md) and [ADR 0207](../adr/0207-a-retired-target-refuses-sends-and-reads-as-nothing.md) are staged. They build on the shipped [Target Holds](2563-target-holds.md).

## Staged until implementation

These are specified but not yet in the checked interfaces or executable Data Files. The implementation children add them together with runtime support:

- `retireTarget` / `RetireTarget` / `talk_retire_target` / `retire_target` in `spec/embedding/talk.ts`, `spec/embedding/talk.go`, `talk.h` and the Elixir binding.
- The Host error `target retired` in each binding's Host error type. `spec/data/host-errors.toml` already lists it.
- Save format 7 in `spec/data/save-format.toml`: `object.retired` after `held`, and input tag 15 `retire target`.
- `retire-target`, `target-retirement-v1` and the optional `delivery` field on the `host error` Report in `spec/data/envelope.toml` and the generated codecs.
- Corpus cases for the [conformance scenarios](../../spec/11-the-trace-and-conformance.md#target-retirement-conformance-scenarios), with `spec/data/corpus.toml` entries.

## Children

| Issue | Scope | Base |
| --- | --- | --- |
| [#2575](https://github.com/odogono/odgn-talk/issues/2575) | This specification | `main` |
| [#2576](https://github.com/odogono/odgn-talk/issues/2576) | TS Core, native and WASM | `main` after #2575 |
| [#2577](https://github.com/odogono/odgn-talk/issues/2577) | Zig Core and C embedding, then a reactor tag | `main` after #2575 |
| [#2578](https://github.com/odogono/odgn-talk/issues/2578) | Go and Elixir Hosts, reactor pins and releases | `main` after #2577 and its reactor tag |
