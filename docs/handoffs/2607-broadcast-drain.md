# Broadcast drain Reports for [#2607](https://github.com/odogono/odgn-talk/issues/2607)

[The specification PR](https://github.com/odogono/odgn-talk/pull/2611)
merged at [`644e92caa`](https://github.com/odogono/odgn-talk/commit/644e92caa16c3e8a00a79c0d9074676f14306580).
See [chapter 9](../../spec/09-embedding.md#broadcast-drain-reports), the
[contract](../../spec/embedding/broadcast-drain.md) and the
[conformance scenarios](../../spec/11-the-trace-and-conformance.md#broadcast-drain-conformance-scenarios).

## Implementation and review

- Both Cores emit the Report at input application. The checked declarations,
  C header, bindings, catalogue and generated tables include it. Protocol 1
  keeps the Report behind `broadcast-drained-v1` in both layouts.
- The [public tests](../../impl/ts/tests/broadcast-drain.test.ts) distinguish
  [the two histories](../research/broadcast-drain.md) on native TS and
  TS/WASM. They also cover early recording, replay, Restore, cancellation
  and automatic driving. [#2605](https://github.com/odogono/odgn-talk/pull/2605)
  is absent from the implementation base. When integrating its example,
  retain the pinned baseline and check the distinction on supporting Cores.
- **First human review complete.** On 2026-12-18 the maintainer confirmed
  the [two vectors at `cff709f1e`](https://github.com/odogono/odgn-talk/blob/cff709f1e990b7140d6b37360fc9796c948bf358/impl/testdata/envelope-frames.json#L219-L232)
  for [#2613](https://github.com/odogono/odgn-talk/pull/2613).
  `codec-broadcast-drained-empty` and `codec-broadcast-drained-multiple`
  encode Report `0x0e` inside completion `0x82` for Broadcast `b1` with
  `[]` and `["d3", "d4"]` respectively.

## Release and adoption

[Reactor 0.43.0](https://github.com/odogono/odgn-talk/releases/tag/reactor-v0.43.0)
was built from [the merge of #2613](https://github.com/odogono/odgn-talk/commit/85663dd876a6bf648fe0ca2e19ca46ed632560b0).
The release asset, published checksum, [Go build](../../impl/go/internal/zigwasm/artifact.json)
and [Elixir pin](../../impl/elixir/lib/north_talk/artifact.ex) agree on SHA-256
`38e2958e833a9cc9193c17e4c1214bf2961a4028a88e938d94d4e51dd6558ed4`.

| Binding | First supporting version |
| --- | --- |
| Native TS and TS/WASM (`@northtalk/ts`) | `0.19.0` |
| Go (`northtalk.org/go`) | `v0.13.0` |
| Elixir (`north_talk`) | `0.6.0` |
| C header and Zig reactor | `0.43.0` |

The Message Layer bindings require `broadcast-drained-v1` before Group
creation or Restore. TS/WASM Hosts supply their own reactor. Elixir checks
both the initial probe and the acknowledgement of the second `hello`.

The [compatibility matrix](../../spec/embedding/broadcast-drain.md#message-layer)
was checked with TS/WASM 0.18.0 and the 0.19.0 candidate against reactors
0.42.0 and 0.43.0. The older Host saw identical Report kinds with either
reactor. The newer Host refused 0.42.0 before Group work and received the
drain before `run started` with 0.43.0. The Elixir candidate also refused
the 0.42.0 override.
