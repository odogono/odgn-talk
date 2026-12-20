# Changelog

Notable changes to the `north_talk` Hex package are recorded here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), with an
Unreleased section for work awaiting a release. `bun run changelog` lists the
unreleased fragments, and `bun run release-notes:elixir 0.1.1` writes a
release's section from them. Language and Cost Model versions are tracked
separately in the Spec's Data Files.

## [Unreleased]

## [0.7.0] - 2026-12-20

### Added

- **spec:** Trace replay now verifies Script order and code identities before applying a Batch Reload, preserving queued inputs across publication and Restore.
- **spec:** Specify how a Host can replace several Scripts atomically while preserving every Live Run and the original callers of outstanding Requests.
- **elixir:** Elixir now pins reactor 0.44.0 (save format `zig/9`), so Hosts can coordinate Batch Reloads across processes, recover changes by attempt id and free guest state when closing a Group.

### Fixed

- **spec:** A `wait for` test now runs within what its waiting Run has left of Fuel per Run and Allocation per Run. A test that can't cover a charge faults the waiting Run at its wait instead of letting it overspend, and saves move to format 9 (#2618).

## [0.6.0] - 2026-12-18

### Added

- **elixir:** The package pins reactor 0.43.0 and requires overrides to negotiate `broadcast-drained-v1` when the owner starts.
- **elixir:** `NorthTalk.pump/2`, `NorthTalk.request_pump/5`, `NorthTalk.call_pump/4` and `NorthTalk.start/1` accept `:fuel_cap`, which bounds the Fuel all of a Group's Scripts spend in one Pump, independently of the per-Script `:fuel_slice` (#2610).
- **spec:** Hosts receive a `broadcast drained` Report listing the Delivery ids each Broadcast or Broadcast Decision created in Script load order, including an empty list when no Script qualified.

### Fixed

- **elixir:** Require Decimal 3.2.1 or later to avoid excessive CPU use when parsing long fractional numbers (CVE-2026-137152).

## [0.5.0] - 2026-12-17

### Added

- **elixir:** Use `NorthTalk.cancel_causal_work/2` between Pumps to cancel queued messages, suspended Runs and descendants while preserving unrelated waits.
- **elixir:** Use `NorthTalk.live_runs/1` to read unfinished Runs and their Targets without changing the Trace. The package pins reactor 0.42.0 and requires overrides to write save format 8.
- **spec:** Both Cores read save formats 1–8. New saves use format 8 to preserve Broadcast ancestry and recorded inputs. Older readers cannot open them.

## [0.4.0] - 2026-12-17

### Added

- **elixir:** The pinned reactor 0.41.0 supports `target-retirement-v1`, so `retire_target/2` works without an override, and a reactor that writes the retired save format 6 is now refused (#2578).
- **elixir:** Hosts can retire a Target with `retire_target`, given a reactor that supports `target-retirement-v1`: later sends to it fail with `target retired`, while surviving Runs read its properties as Nothing.
- **spec:** Specify Target Retirement, which lets a Host cancel a Target's work and dispose it permanently: later Script and Host sends are refused, while surviving Runs read its properties as Nothing and its Elements as an empty collection.

### Fixed

- **spec:** A save taken while a Host Delivery or Request is still queued now round-trips: saving the restored Group before its next Pump gives the same bytes and State Fingerprint on both Cores (#2582).

## [0.3.1] - 2026-12-16

### Fixed

- **elixir:** The pinned reactor 0.40.1 lets a Segment finish committing or rolling back when a Host callback holds its own Target (#2563).

## [0.3.0] - 2026-12-16

### Added

- **elixir:** Hosts can hold, release and cancel work for one Target with a reactor that supports `target-holds-v1`.
- **spec:** The embedding specification defines how Hosts can hold, release or cancel work for one Target while other Targets keep running.

### Fixed

- **elixir:** The pinned reactor now supports Target Holds without a local build and writes save format 6 while reading versions 1–5 (#2563).

## [0.2.0] - 2026-12-15

### Added

- **spec:** A fire-and-forget Operation may now be declared Segment-bound, and the standard `timer` factory takes an optional Segment Coordinator, so a timer scheduled in a Segment that rolls back is discarded with it whichever call came first (#2556).

## [0.1.0] - 2026-12-15

### Added

- **elixir:** The first release on Hex. The Elixir Host runs Scripts on the Zig Core's `wasm32-wasi` reactor in Wasmex, and its compile step fetches the pinned reactor release and checks its SHA-256, so a consumer needs neither Go nor Zig.
