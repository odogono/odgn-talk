# Batch Reload expectation approval

On 2026-12-20 the maintainer explicitly approved all three sets of expectations
for [#2617](https://github.com/odogono/odgn-talk/issues/2617).

- [Wire examples](https://github.com/odogono/odgn-talk/blob/19220f52c33b558db150e9f257bd345c161d1356/impl/testdata/envelope-frames.json#L361-L430) from [#2623](https://github.com/odogono/odgn-talk/pull/2623) at `19220f52c` cover seven requests and seven result shapes, from `preflight-reload` through `reload-released`. The prepared example carries the current value of `n` (57) across a replacement that declares 150.
- [Buffered prompt answer](../../../corpus/reload/batch-reload-prompt/case.trace) from [#2627](https://github.com/odogono/odgn-talk/pull/2627) at `2f0dede65` keeps the answer between two queued Requests through two publications. The original delivery completes once with 42.
- [Two publications before Restore](../../../corpus/save-restore/batch-reload/case.trace) from #2627 at `2f0dede65` preserves exact source scalars and carried state. Both queued Requests run once on the final code after Restore.

Only the two Unblessed headers were removed. The remaining Trace bytes and
the envelope vectors are unchanged from the reviewed revisions.
