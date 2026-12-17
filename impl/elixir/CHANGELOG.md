# Changelog

Notable changes to the `north_talk` Hex package are recorded here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), with an
Unreleased section for work awaiting a release. `bun run changelog` lists the
unreleased fragments, and `bun run release-notes:elixir 0.1.1` writes a
release's section from them. Language and Cost Model versions are tracked
separately in the Spec's Data Files.

## [Unreleased]

## [0.5.0] - 2026-12-17

### Added

- **elixir:** The pinned reactor supports `NorthTalk.cancel_causal_work/2` and `NorthTalk.live_runs/1`, and reactor overrides must now write save format 8.
- **spec:** Hosts can cancel work by Delivery or Broadcast id between Pumps while preserving unrelated waits, and new saves use format 8, which older readers cannot open.
- **spec:** Specify how Hosts can cancel outstanding work by Delivery or Broadcast between Pumps while preserving unrelated work on the same Target.
- **elixir:** With a reactor that supports `live-runs-v1`, Hosts can use `NorthTalk.live_runs/1` to read unfinished Runs and their Targets without changing the Trace.
- **spec:** The embedding Spec defines how Hosts can list Live Runs and their Targets between Pumps without changing the Trace.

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
