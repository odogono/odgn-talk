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

Keep #2607 open through rollout. Development bindings request
the feature when available. Legacy reactors can still start during this
stage. Do not publish these bindings as requiring drain Reports yet.

1. Release the gated reactor. Replace the [Go development artifact](../../impl/go/internal/zigwasm/artifact.json)
   with a build from the release tag and refresh the
   [Elixir pin](../../impl/elixir/lib/north_talk/artifact.ex) from 0.42.0.
   TS/WASM Hosts supply a matching reactor.
2. Move the feature from optional to required in the TS/WASM and Go
   feature lists. Add it to Elixir's `Artifact.required_features/0` and
   retain the second `hello` acknowledgement check. Verify that a missing
   request or acknowledgement after fallback prevents Group creation
   and Restore before publishing the bindings.
3. Verify the [compatibility matrix](../../spec/embedding/broadcast-drain.md#message-layer)
   and record the first supporting versions and reactor digest here.
