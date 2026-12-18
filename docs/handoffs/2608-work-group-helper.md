# Experimental Work Group helper for [#2608](https://github.com/odogono/odgn-talk/issues/2608)

[#2606](https://github.com/odogono/odgn-talk/issues/2606) recommended Host
tracking with a [Broadcast drain Report](2607-broadcast-drain.md). This
helper tests that design on native TS and Zig/WASM. It lives in the
[example](../../impl/ts/examples/work-groups/helper.ts) and is not exported.
Scripts stay unaware of Work Groups.

## The helper

`Driver` wraps one Script Group and implements the `WorkGroups` interface.
A second implementation could keep accounting in the Core without changing
callers.

- **Admission.** `open(label, policy)` returns a handle. `deliver`, `request`
  and `broadcast` admit to a Work Group, or ungrouped with `null`. The helper
  is the only way to admit anything, so it knows every root.
- **Reports.** `pump`, `reload`, `replaceLibrary`, `cancel` and `restore`
  consume their batch once. A drain Report installs its recipient roots
  before any of their Run Reports, even after admission closed.
- **Finishing.** A closed group with no undrained Broadcasts, live Runs or
  queued messages ends in one state. When several apply, `interrupted`
  wins over `cancelled`, then `failed`, then `complete`. Interruption means
  Reload or library replacement discarded a member Run or message. Fuel
  includes ended and discarded Runs. `release` removes a finished group.
  Each `open` takes a new generation, so a handle kept past `release` is
  refused once the label is reopened.
- **Checkpoints.** `checkpoint()` returns the Group bytes and a record with
  their SHA-256. `Driver.restore` refuses a record paired with other bytes
  before restoring the Group, and uses full Restore only. Each helper gets
  a fresh timeline token. Handles from another timeline are refused, even
  when the label and every Delivery id match.
- **Policy.** Outcomes are collected by default. `cancelSiblingsOnFailure`
  cancels the rest of a group when an admitted Delivery's own Run fails. A
  caught descendant error leaves recovery running. A deadline cancels before
  any Pump at or after it. A budget is checked between Pumps, so `over`
  reports what one Pump spent beyond it.

## Exactness

The totals are exact only if:

1. every admission and every report-returning call goes through the helper,
2. each checkpoint's record and bytes are saved and restored together, and
3. only full Restore is used.

When the helper detects a broken precondition, it marks the affected groups
inexact and lists the gap in `status().gaps`. Their Fuel is then a partial
total. Gaps no group can own, such as a bypassed admission, go in
`Driver.gaps`.

| Loss | Detected by | Result |
| --- | --- | --- |
| Admission outside the helper | A Report for a root it never admitted | `Driver.gaps`. Groups stay exact unless one has an undrained Broadcast. |
| A batch with a drain, whose recipient is still live | That recipient's next Report | Groups with undrained Broadcasts become inexact. A sweep settles them. |
| A batch that started Runs | The next Run id for that Script skipping a number | Every unfinished group becomes inexact. |
| A batch in which every recipient finished | Not detected | The Broadcast stays outstanding. `cancel` sweeps it and marks the group inexact. |
| Record saved apart from its bytes | SHA-256 mismatch | `restore` refuses before changing anything. |

A per-root query was left out. It recovers live counts but not ended Runs'
Fuel or whether a Broadcast drained.

## Results

The 27 tests in [`work-groups.test.ts`](../../impl/ts/examples/work-groups/work-groups.test.ts)
pass on native TS and Zig/WASM. `bun impl/ts/examples/work-groups/run.ts`
checks that both Cores produce the same output.

- #2605's two Broadcast histories now differ only by their drain Reports.
  Without them, the batches are still identical, which keeps the pinned
  baseline reproducible.
- A budget of 10 still spent 81 Fuel in one Pump, or 26 with a Pump cap of
  10. Two pending charges of 80 spent 160 before the helper cancelled, while
  an unrelated root waited unaffected.
- The four failure-policy cases matched #2606. A Script Variable written
  before the failure kept its value, and an ungrouped request on the same
  Script replied in all four.

## Before publishing

Each of these is a guarantee a public helper would make. Accept or change
each one before publishing.

1. **Driver ownership.** The helper does not wrap `requestPump`, `callPump`,
   Decisions, Deliveries to Host objects, `settle`, Run stop, cancel and
   rewind, or target controls. Each must be wrapped or documented as a
   bypass.
2. **Best-effort exactness.** `exact` means no detected gap. One loss stays
   invisible until a sweep. Recovering it needs retained Core state
   ([#2609](https://github.com/odogono/odgn-talk/issues/2609)).
3. **Record format.** `work-groups-v1` is plain JSON beside the Group bytes,
   with no migration story yet.
4. **No strict ceiling.** Budgets observe and then cancel. A shared ceiling
   that refuses charges needs the Core ([#2609](https://github.com/odogono/odgn-talk/issues/2609)).
5. **Roots outside a group.** A Run awakened by a group's message keeps its
   own root and pays outside the group. So do timer and Notification roots
   unless the Host admits them to that group.
6. **Interface stability.** The `WorkGroups` names are provisional.
