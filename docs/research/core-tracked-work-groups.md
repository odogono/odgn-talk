# Core-tracked Work Groups: ceilings, recovery and identity

[#2609](https://github.com/odogono/odgn-talk/issues/2609) asks whether a
Script Group should retain Work Group records so that a Host gets a strict
shared Fuel ceiling, recovers totals after a lost report batch and cannot
cancel reused work with a stale identity. It is the last part of
[#2606](https://github.com/odogono/odgn-talk/issues/2606), after the
[Broadcast drain Report](../handoffs/2607-broadcast-drain.md) and the
[Host helper](../handoffs/2608-work-group-helper.md).

**Recommendation: keep Work Groups in the Host.** Proceed with Core tracking
only if a concrete Host needs a strict shared ceiling, or needs Fuel recovered
after losing a batch. No such Host is known today. Fix
[#2618](https://github.com/odogono/odgn-talk/issues/2618) either way: a guard
test can overspend Fuel per Run, and any future pool needs the same rule.

The prototype answered every question the issue asked. A shared pool can be
strict, and with a running total it costs −8% to 8% on call-heavy work,
within the benchmark's noise, and 9–13% on instruction-heavy loops. Its cost is
permanent: a new save section, replay inputs, a Limit word and five calls on
every binding, for a guarantee no current Host has asked for.

## How this was measured

- **On `main`.** [`counterexamples.test.ts`](../../impl/ts/examples/work-groups/counterexamples.test.ts)
  reproduces both counterexamples with public calls on native TS and
  Zig/WASM. These are the only results checked on Zig. The pool, lost-batch,
  Core-label and overhead results below are native TS only.
- **Prototype.** Branch [`prototype/core-work-groups-2609`](https://github.com/odogono/odgn-talk/tree/0ab7b386075261b0e774f159f5e601c7d1a77ea6)
  adds Work Groups to the native TS Core only. A `CoreDriver` implements the
  [#2608 interface](../../impl/ts/examples/work-groups/helper.ts), so the
  helper's 27 scenarios run unchanged against both designs. All pass on Core
  tracking except the four that model a caller bypassing the helper.
  [`pool.test.ts`](https://github.com/odogono/odgn-talk/blob/0ab7b386075261b0e774f159f5e601c7d1a77ea6/impl/ts/examples/work-groups/pool.test.ts)
  holds the comparisons below.
- **Estimated, not built.** Zig, Trace and replay, State Fingerprint coverage,
  Decisions, the bindings, and Reissue of restored calls against a pool.

## A strict shared pool

The prototype keeps one running total per Work Group, including cleanup, and
checks the whole charge against the pool before spending it. A refusal is a
Limit Fault with the new Limit word `pool`, or a `limit` charge result.

| Case | Pool | Result |
| --- | ---: | --- |
| Guarded observation (#2609 counterexample 1) | 14 | The patrol entered its wait at 14. The guard test was refused before running: `limit fault` at **14**, `pool`. With only `fuelPerRun: 14` it ends at **20**. The alert Handler, under its own pool of 7, completed at 7. |
| Two 60-Fuel instructions and an unrelated root | 100 | The first smith completed at 79. The second was refused at its call, spending **0**. The apprentice outside the group completed in the same Pump. |
| Two asynchronous charges of 80, FIFO | 120 | After 28 spent: `accepted`, `limit`, and `accepted` for an unrelated call. The group ended at **108**. |
| Ordinary cancellation with an exhausted pool | 63 | Cleanup ran in full. The group spent **211**, within one Cleanup Budget (1,000) of the pool. |
| A busy member drains the pool | 60 | The loop faulted at 46 with `pool`. The waiting patrol stayed live at 14, then faulted with `pool` when the next alert's guard needed Fuel. The group ended at exactly **60**. |
| The Door's alert wakes an earlier patrol | 40 | The opening paid 36. The patrol's guard test and resumed Segment paid 24 on its own root, outside the pool. |

### What a ceiling includes

- **Covered and refused before spending.** Every instruction, a Capability's
  declared cost, synchronous `Charge`, asynchronous `requestCharge` in drain
  order, and each guard test. A guard test is charged to the waiting Run and
  runs within what the pool has left. If it can't finish, the waiting Run
  faults at its wait. Restored-call Reissue charges through the same paths,
  so it should be covered, but no test exercised it.
- **Counted but never refused.** Cleanup after ordinary cancellation. The
  guarantee is the pool plus at most one Cleanup Budget per cancelled member
  Run. Causal Work cancellation runs no cleanup, so a Host sweep adds nothing.
- **Outside the pool.** A Run woken by a member's message keeps its own root
  and pays there. So do Host timer, Notification and callback roots unless
  the Host admits them with the label. Unmetered Host work is outside every
  Fuel limit.

### Exhaustion is not termination

An empty pool only refuses charges. Members waiting on a timer, a call or a
message stay live until they next need Fuel, then fault with `pool`. A Host
that wants the group finished cancels the survivors between Pumps, as it
does today. Ending the group on exhaustion would be a lifetime policy, and
policy stays in the Host.

### Fixed allowances

Not rebuilt. In [#2606](https://github.com/odogono/odgn-talk/issues/2606#issuecomment-7835133690)
an even split of 100 refused a 60-Fuel instruction with 93 unused, doubling
the allowances let 188 through, and an allowance cannot cap a Broadcast as a
whole. A shared pool has none of these problems.

## A lost batch, then Save and Restore

A two-recipient Broadcast drains in a Pump the driver never observes. One
recipient finishes at once. The other sends a child and waits. The driver
then saves, restores and pumps to completion.

| | Host tracking (#2608) | Core tracking |
| --- | --- | --- |
| At Restore | `pending` on `b1`, 0 Fuel, `exact: false` with gap `unknown root d1` | `pending` on `d1`, **51** Fuel, exact |
| Finished | Still `pending` on `b1` until a sweep | `complete`, **54** Fuel |
| Outcomes | 0 of 3 | 1 of 3 |

Core tracking recovers membership, outstanding work, interruption and
cumulative Fuel, including Runs that ended in the lost batch. Neither design
recovers individual outcomes from the lost batch: the Core does not retain
them. Core tracking's one outcome is the slow recipient's, which ended after
Restore. Retaining them
would cost roughly 12–20 bytes per Run (id, root, outcome tag, Fuel) until
release, growing with every Run rather than every group, and replay would
need them. The Host already receives each outcome once in a report.

The prototype keeps a group's record until the Host releases it, and refuses
`release` while the group is open, has an active root or has an undrained
Broadcast. A released record leaves nothing in the save.

## Identity

| Case | Raw Delivery id | Core label (prototype only) | #2608 handle |
| --- | --- | --- | --- |
| Restore, then reuse the spelling | Ends the unrelated new `d1` | Ends the new group's work | Refused: `stale Work Group handle` |
| Release, then reopen the label on the same timeline | – | Ends the new group's work | Refused: `released Work Group handle` |

The Core-label column comes from the prototype's `pool.test.ts`, because
`main` has no Core labels. The other two columns run on `main` in
`counterexamples.test.ts`. A label is no safer than a Delivery id: both are
reused after Restore.
Handles bound to a timeline close the Restore case without Core support.
Release and reopen needed a second fix: the #2608 handle first carried no
generation, so a handle kept from before `release` reached the reopened
group. The helper now gives each `open` a new generation, kept in the
checkpoint record, and refuses a handle whose generation is not the label's
current one. A Core-minted id or epoch would only protect callers who bypass
the helper.

## Cost

### Overhead per charge

The [benchmark](https://github.com/odogono/odgn-talk/blob/0ab7b386075261b0e774f159f5e601c7d1a77ea6/impl/ts/examples/work-groups/bench.ts)
pumps 200 deliveries of one worker inside a Work Group, beside suspended
Runs spread across the groups. `calls` makes 200 Capability calls per Run.
`loop` runs 20,000 Script Variable updates, each a separate charge. Times are
medians of nine interleaved samples on native TS. `none` opens no Work
Group. `total` is the running total. `scan` sums live member Runs on each
check, and was skipped at 1,000 Runs.

| Workload | Suspended | Groups | none ms | total ms | total Δ | scan Δ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| calls | 10 | 1 | 34.6 | 35.2 | 2% | 597% |
| calls | 10 | 10 | 43.4 | 39.8 | -8% | 493% |
| calls | 10 | 100 | 36.6 | 39.2 | 7% | 617% |
| calls | 100 | 1 | 38.1 | 40.0 | 5% | 5000% |
| calls | 100 | 10 | 38.0 | 41.1 | 8% | 5101% |
| calls | 100 | 100 | 35.8 | 37.9 | 6% | 5196% |
| calls | 1000 | 1 | 36.8 | 37.6 | 2% | not run |
| calls | 1000 | 10 | 38.0 | 39.9 | 5% | not run |
| calls | 1000 | 100 | 37.0 | 37.6 | 2% | not run |
| loop | 10 | 1 | 1042.1 | 1180.4 | 13% | 2763% |
| loop | 10 | 10 | 886.9 | 1000.0 | 13% | 2420% |
| loop | 10 | 100 | 930.6 | 1051.5 | 13% | 2622% |
| loop | 100 | 1 | 881.3 | 979.8 | 11% | 21359% |
| loop | 100 | 10 | 936.0 | 1021.9 | 9% | 20443% |
| loop | 100 | 100 | 934.4 | 1049.0 | 12% | 20079% |
| loop | 1000 | 1 | 927.9 | 1031.3 | 11% | not run |
| loop | 1000 | 10 | 904.3 | 1007.9 | 11% | not run |
| loop | 1000 | 100 | 900.9 | 998.5 | 11% | not run |

- **A running total is flat.** It costs −8% to 8% on calls, within the
  bench's noise band, and 9–13% on the loop, independent of suspended Runs and groups.
  The loop cost is one cached pool read per charge on the slow path.
- **Scanning is not viable.** It grows with the number of live Runs. At 100
  suspended Runs it is about 50× slower on `calls` and about 200× slower on
  `loop`.
- **Not measured.** `none` already includes the prototype's hooks, so
  it slightly understates the cost against `main`. Zig was not measured.


### Retained state and format

| Area | Cost |
| --- | --- |
| Save | A new optional section. **63 bytes** for one group with ten active roots: label, flags, ceiling, running total, active roots and undrained Broadcasts. Versioned on every Core. |
| State Fingerprint | Must cover the section. The pool's total decides which later charge faults. |
| Trace and replay | Opening, closing, releasing and cancelling a group become Host Inputs, and each admission records its label. Without them, replay cannot reproduce a `pool` fault. Not built. |
| Reports and catalogue | A `workGroup` field on `run accounting` and `causal work`, and the Limit word `pool`, through the Report catalogue, generated codecs and vectors. |
| Bindings | Five Group calls on native TS, TS/WASM, the C header, Go and Elixir, behind a Message Layer feature. |
| Core code | 452 lines in the TS prototype, about 90 of them for pool checks in `machine.ts`. Zig would need the same checks in its interpreter, its fast paths and observation, plus the table and save section. |
| Decisions | Not built. `decide` and `decideBroadcast` would need the label and drain handling too. |
| Host code | The `CoreDriver` is 360 lines against the helper's 596, because membership and Fuel move into the Core. Policy and outcomes stay in the Host. |

## Which checks belong where

| Guarantee | Host helper | Core needed |
| --- | --- | --- |
| Membership, including Broadcast recipients | Yes, with the drain Report | – |
| Exact totals while the driver sees every batch | Yes | – |
| Detecting most lost batches | Yes ([#2608](../handoffs/2608-work-group-helper.md#exactness)) | – |
| Recovering Fuel and membership after a lost batch | No | Retained records |
| A strict shared ceiling | No: overspend before the Host can cancel | Pool checks on every charge path |
| A strict per-Run ceiling | – | [#2618](https://github.com/odogono/odgn-talk/issues/2618) |
| Stale identity after Restore | Timeline-bound handles | – |
| Stale identity after release | Generation-bound handles | – |

## Next steps

1. Fix [#2618](https://github.com/odogono/odgn-talk/issues/2618) on both Cores.
2. Decide #2606 by the rule above. If no Host needs a strict shared ceiling or
   recovery after a lost batch, close it with Host tracking.
3. If Core tracking goes ahead, start from the pool rules above, specify the
   save section and replay inputs first, and build Zig before any binding.
