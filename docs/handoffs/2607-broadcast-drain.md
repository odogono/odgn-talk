# Broadcast drain Reports for [#2607](https://github.com/odogono/odgn-talk/issues/2607)

- **Required base** is [#2611](https://github.com/odogono/odgn-talk/pull/2611)
  on `docs/grill-issue-2607` starting at
  [`74c76e886`](https://github.com/odogono/odgn-talk/commit/74c76e8860b95bdb272e598efa759eb636426723)
  or its merged successor on `main`. Read
  [chapter 9](../../spec/09-embedding.md#broadcast-drain-reports), the
  [contract](../../spec/embedding/broadcast-drain.md) and the
  [conformance scenarios](../../spec/11-the-trace-and-conformance.md#broadcast-drain-conformance-scenarios).
- **Implemented in** this change are the specification, glossary,
  [ADR 0212](../adr/0212-hosts-learn-all-broadcast-recipients-when-the-input-drains.md)
  and required scenarios. No runtime support ships here.
- **Remaining work** includes both Cores, public bindings, checked
  declarations, catalogue, codecs, tests and releases. Keep #2607 open
  until these are verified.
- **Approval still needed** for the first human review of the empty and
  multi-recipient vectors in [the shared frames](../../impl/testdata/envelope-frames.json).
  Neither vector exists yet. Record the reviewed revision and review link
  when available.

## Implementation PR

Follow the [Spec change-impact guide](../agents/spec-changes.md). Land the
checked interfaces and catalogue together with their consumers.

1. Emit at input application in TS and Zig. Keep Zig's recipient selection
   pass separate from Report order. Update `spec/embedding/talk.ts`,
   `spec/embedding/talk.go` and `impl/zig/include/talk.h` with native TS,
   TS/WASM, Go, Elixir and Zig/C. Compare APIs, C layout and Report
   ownership. Check the public scenarios on both Cores.
2. Gate JSON and binary emission on `broadcast-drained-v1`. Exclude the
   Report before writing separators and list counts for legacy Hosts.
   Add Report tag `0x0e` to `spec/data/envelope.toml`. Run
   `bun run envelope:generate` and `bun run spec:gen`. Update the four
   codecs and run them against the shared vectors. Exercise malformed
   completions separately. Remove the staging notices in chapter 9 and
   [the binary contract](../../spec/embedding/request-pump-binary.md).
3. Check [the two histories](../research/broadcast-drain.md). If
   [#2605](https://github.com/odogono/odgn-talk/pull/2605) has landed,
   update `impl/ts/examples/work-groups/measurements.ts` to assert the
   distinction. Keep the pinned example reproducible. There is no build
   dependency on that PR or on a Work Group API.

## Release and adoption

Publish the gated reactor first. Refresh the [Go artifact](../../impl/go/internal/zigwasm/artifact.json)
and [Elixir pin](../../impl/elixir/lib/north_talk/artifact.ex) before making
support mandatory at startup. In Elixir, check that the probe advertises
`broadcast-drained-v1`, request it in the second `hello` and verify the
reply. TS/WASM Hosts supply a matching reactor.
Verify the [compatibility matrix](../../spec/embedding/broadcast-drain.md#message-layer)
and record the first supporting versions and reactor digest here.
