# Guard test limits for [#2618](https://github.com/odogono/odgn-talk/issues/2618)

[ADR 0214](../adr/0214-guard-tests-run-within-the-waiting-runs-limits.md)
replaces chapter 8's uncapped event tests. A `wait for` test runs within
what its waiting Run has left of Fuel per Run (or Cleanup Budget) and
Allocation per Run. A test that can't cover a charge stops, takes no
Decision, and readies the waiting Run to fault at its `wait for` on its next
turn. Other limits a test reaches still only fail the test.

The spec, the TS Core and the Zig Core change together. Both Cores write
save format 9 and read versions 1–9. Version 9 lets the `limited` resume
variant (tag 14) carry a guard test's Fuel fault and adds `alloc limited`
(tag 17). TS now reads tag 14, which it refused before.

## Conformance review

Two Trace expectations await first-blessing review:

- [`limits/event-tests-fault-on-resume`](../../corpus/limits/event-tests-fault-on-resume/case.trace)
  was blessed under the old rule and is rewritten. The waiting Run now
  faults at its wait with 19 of its 20 Fuel, where the old case ran to 33
  of 15.
- [`limits/event-test-alloc-fault`](../../corpus/limits/event-test-alloc-fault/case.trace)
  is new, for the allocation fault and tag 17.

Both cases leave the waiting Run ready to fault across a Pump boundary, so
save/restore replay carries the new resume through a save. TS and Zig agree
in both replay modes and in the cross-Core replay.

## Before release

1. Tag a `reactor-v*` release with the change, then run
   `python3 impl/go/build-artifact.py reactor-vX.Y.Z` and pin the same
   SHA-256 in [`artifact.ex`](../../impl/elixir/lib/north_talk/artifact.ex).
   `@save_format` is already `zig/9`. Elixir's weekly tests fail against
   the old pin until then.
2. Release `@northtalk/ts`, `northtalk.org/go` and `north_talk` from it.
