# Target Holds expectation approval

On 2026-12-16 the maintainer explicitly approved all four examples from
[PR #2565](https://github.com/odogono/odgn-talk/pull/2565) at `0e93e1c12`
for [#2563](https://github.com/odogono/odgn-talk/issues/2563).

- [Callback](../../../corpus/cancellation/target-hold-crossing/case.trace) — two holds with a release between them preserve the final hold through Save and Restore. The next delivery runs only after release.
- [Cancellation](../../../corpus/cancellation/target-holds/case.trace) — B completes while A is held. Cancellation ends A’s suspended Run and two queued deliveries, leaving the Decision undecided.
- [Restore](../../../corpus/save-restore/target-holds/case.trace) — a saved release lets the queued deliveries run before the expired wait resumes.
- [Inspection](../../../impl/testdata/envelope-frames.json) — the `inspection-held-targets` vector represents the held object as `"heldTargets":[["item","a"]]`.

Only the three Unblessed headers were removed. The Trace records and inspection vector are byte-for-byte unchanged from the reviewed commit.
