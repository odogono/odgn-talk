# Bun contact import Example Host expectation approval

On 2026-12-11, the maintainer reviewed and accepted the case below, after
[PR #2484](https://github.com/odogono/odgn-talk/pull/2484) merged (#2478).

## Approved case

- `examples/imports-contacts`

Only the `Unblessed` comment header changes in this expectation, and the
recorder no longer writes it. Host Inputs, Core output records, source
positions, code identities, Fuel and allocation stay byte for byte as PR #2484
recorded them.

## Evidence and boundaries

The [Bun contact import Example Host](../../../impl/ts/examples/imports/README.md)
recorded the Trace with a manual Clock. Its one Operation, the suspending
`contacts.save`, replays from the recorded `answer` and `fail` inputs, so the
case has no Stubs. `bun run corpus:bless examples/imports-contacts` then wrote a
byte-identical expectation, with the TS and Zig runners agreeing. The case is in
the Go passing gate, and `imports.test.ts` fails if a fresh recording differs.

The expectation review follows
[chapter 11](../../../spec/11-the-trace-and-conformance.md#bless).
