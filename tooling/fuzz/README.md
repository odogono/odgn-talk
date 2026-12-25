# Differential fuzzer

Generates Scripts and Host Input sequences, runs them on the Core, and checks the Traces against conformance oracles. [ADR 0009](../../docs/adr/0009-twin-cores-held-to-bit-for-bit-parity.md) makes fuzzing required practice, outside the normative Spec. [The historical research](../../docs/research/differential-fuzzing.md#historical-proposal) records the original proposal and its superseded assumptions. The [oracle contract](#oracle-contract) below describes this harness ([#138](https://github.com/odogono/odgn-talk/issues/138)).

```sh
bun run fuzz smoke [--seed <n>] [--count <n>] [--output <dir>] [--budget-ms <n>] [--profile <features>] [--zig-runner <path>]
bun run fuzz campaign [--seed <n>] [--output <dir>] [--budget-ms <n>] [--search-ms <n>] [--reduction-ms <n>] [--profile <features>] [--zig-runner <path>]
bun run fuzz schedules [--output <dir>] [--budget-ms <n>] [--zig-runner <path>]
bun run fuzz reproduce <case.json> [--zig-runner <path>]
bun run fuzz minimize <case.json> [--output <file>] [--budget-ms <n>] [--zig-runner <path>]
```

- **`smoke`** runs 64 cases within two minutes and stops at the first finding. With `--seed 1` it is deterministic. The weekly [TS workflow](../../.github/workflows/ts.yml) runs it that way in [dual-Core mode](#dual-core-mode).
- **`campaign`** searches for 20 minutes, then minimizes up to two retained findings, within 30 minutes in all. The [nightly Woodpecker pipeline](../../.woodpecker/nightly.yaml) runs one against the Zig Core from a fresh seed and prints each finding's summary and cases to its log. Start it by hand as a manual Woodpecker pipeline, with `SEED` and `BUDGET_MINUTES` variables.
- **`schedules`** checks each Core against the [Schedule Model](#schedule-model). CI runs it on every PR that touches a Core or this directory.
- **`--zig-runner`** also runs each case on the Zig Core and compares the complete Traces with TS's ([below](#dual-core-mode)).
- **`reproduce`** reruns a saved case and prints its findings.
- **`minimize`** reduces a saved case while its first finding keeps the same signature, and writes the smaller case.
- **Seeds** are unsigned decimal integers. Case *n* of a run uses seed + *n*, so any case can be regenerated from the summary's seed alone. With no `--seed`, the clock picks one.
- **`--profile`** limits generation to a comma-separated subset of `compute`, `dispatch`, `suspend`, `join`, `decision`, `error`, `scope`, `effect`, `loop`, `send` and `timer`.
- **Exit codes:** 0 for no findings, 1 for findings (or nothing to minimize), 2 for invalid arguments, 3 for `schedules` stopped by its budget with no finding.

## Findings

The output directory, `fuzz-findings/` by default, holds `summary.json`: the seed, commit, case count, finding count and a histogram of Trace record kinds. Each distinct finding signature gets its own directory, written before any reduction starts:

| File | Contents |
| --- | --- |
| `case.json` | The case as generated. Pass it to `reproduce` or `minimize`. |
| `result.json` | Every finding, with the first differing Trace line. |
| `actual.trace` | The Trace the case produced. |
| `zig.trace` | The Zig Core's Trace, with `--zig-runner`. |
| `minimized.json`, `reduction.json` | The reduced case, and how the reduction went. Only for the first two findings, within budget. |

To work on a nightly finding, save its `case.json` from the pipeline log into `fuzz-findings/<signature>/`, [build the Zig worker](#dual-core-mode), then:

```sh
bun run fuzz reproduce fuzz-findings/<signature>/case.json --zig-runner .cache/zig-fuzz/bin/talk-fuzzworker
bun run fuzz minimize fuzz-findings/<signature>/case.json --output minimized.json --zig-runner .cache/zig-fuzz/bin/talk-fuzzworker
bun run fuzz reproduce minimized.json --zig-runner .cache/zig-fuzz/bin/talk-fuzzworker
```

A `differential-zig` finding is Zig's. Leave out the runner for a finding from the TS oracles alone. Older `differential` findings came from the native Go Core's worker, removed in #1055.

A fixed divergence becomes a corpus case under [`corpus/`](../../corpus/), blessed by the corpus procedure.

## How it works

- **Cases** ([`model.ts`](src/model.ts)) are a setup, Scripts, and abstract Host Inputs with symbolic references, such as "settle the *n*-th pending call". The [runner](src/runner.ts) resolves them against the Core's own state; one with nothing to act on is a no-op. A case also keeps the choices it was generated from, so the minimizer can shrink choices and regenerate.
- **The generator** ([`generator.ts`](src/generator.ts)) builds valid Scripts by construction from the grammar Data File and never calls a Core's checker. Compute Handlers vary inline and margin-stripped fences, multiline and nested holes, escapes, exact tab/space margins and raw fence widths. Their text results are Script Variables observed by Trace and save/restore oracles. Every eighth case is an invalid mutation with one known diagnostic.
- **Oracles** ([`oracles.ts`](src/oracles.ts)) check every case for Trace invariants, generator validity, concrete replay, save and restore at Pump boundaries, one-Segment rollback, Group Fingerprints, metamorphic relations (renaming locals, extra `> vars` reads, display round trips) and limit sweeps. Mutations are checked against their diagnostic.
- **Workers** ([`controller.ts`](src/controller.ts), [`worker.ts`](src/worker.ts)) run cases in a child process with a watchdog, so a hang or crash is a finding rather than a stalled campaign. A crash is rerun in a fresh process before it counts. Output from a stopped worker is ignored when its replacement starts, so late responses cannot answer the replacement's requests.
- **Minimization** ([`minimize.ts`](src/minimize.ts)) first deletes and shrinks choices, then reduces concrete Host Inputs and Script syntax.

## Dual-Core mode

With `--zig-runner <path>`, every case also runs on the Zig Core's worker ([`fuzzworker.zig`](../../impl/zig/src/corpus/fuzzworker.zig)), which replays through the Zig Corpus runner's replay Host. The first differing line of the two complete Traces is a `differential-zig` finding. The TS oracles still run on the TS Core alone. Build the worker from the repository root:

```sh
(cd impl/zig && zig build fuzzworker --prefix ../../.cache/zig-fuzz)
bun run fuzz smoke --seed 1 --zig-runner .cache/zig-fuzz/bin/talk-fuzzworker
```

The Zig worker speaks the [worker](src/worker.ts) protocol of one JSON request and response per line on stdin and stdout, and do no filesystem or network I/O:

- **`capabilities`** answers with the protocol `version`, the `features` it supports, and the Core's `languageVersion` and `costModel`. The run stops with an error if these versions differ from the TS worker's, or if a case's profile has a feature the worker doesn't list.
- **`run`** replays a case's Host Inputs through its Core's corpus runner's replay Host, resolving each symbolic reference against that Core's own Trace exactly as [`runner.ts`](src/runner.ts) does. It answers with the `execution` that `evaluate` compares: the Trace, the action and record counts, and Group Fingerprints around each input. A case the harness can't run, such as one with no lifecycle Stub for a Segment, is a `generator` finding; any other failure is a `worker-exception` finding.
- **Anything else** gets `{"error": …}`.

The worker runs no oracles, so a divergence it finds in replay, rollback or metamorphic behaviour shows up only as a Trace difference against TS.

## Schedule Model

Comparing the Cores can't catch a scheduling mistake they share. `schedules` checks each one separately against a small model of `wait for first of`, written from [chapter 5](../../spec/05-handlers-messages-and-scheduling.md#joins) ([#2636](https://github.com/odogono/odgn-talk/issues/2636)):

```sh
bun run fuzz schedules --zig-runner .cache/zig-fuzz/bin/talk-fuzzworker
```

- **The Spec decides.** When the model and a Core disagree, read the Spec to find which is wrong. A confirmed Core bug becomes a corpus case; otherwise fix the model.
- **The model** ([`schedule-model.ts`](src/schedule-model.ts)) imports nothing, so it can't inherit a Core's behaviour. For each Pump it predicts the members started, how the Run was left, the late replies and the members abandoned, then `it` and both Result Targets. It never predicts Fuel.
- **The adapter** ([`schedules.ts`](src/schedules.ts)) carries out each schedule through the [workers](#how-it-works). The model names where a Fuel Slice ends: before A, after A, or after B but before `end`. The adapter finds the least slice for each stop on that Core, and a stop it can't reach is a finding.
- **Save and Restore:** each schedule is rerun with one Save and Restore on the same Core, at every point between Pumps that [chapter 11](../../spec/11-the-trace-and-conformance.md#save-and-restore-replays) allows, including with replies queued. The Trace must equal the uninterrupted one without the lines the restore adds.
- **Findings:** each distinct mismatch prints the shortest schedule that shows it, with its Host Inputs and the expected and observed outcomes. Its `case.json` is saved under `--output`, and `reproduce` checks it against the model again.

**Bounds.** All of these are explored, without sampling: 54 schedules over 22 states, at most 8 Host Inputs after the Delivery, and 233 restored reruns. The output says `complete`, or `incomplete` with counts if `--budget-ms` ran out.

- One Script, one Run and one `wait for first of`, with two suspending Operation calls and distinct Result Targets.
- Each member is answered successfully once, after it starts.
- Every Pump has something to do, none preempts the Run after its Join resumes, and the Clock never moves.

`send` members, failures, cancellation, deadlines and concurrent Host Inputs are left for other models.

## Oracle contract

[Chapter 10](../../spec/10-save-and-restore.md#saving) and [chapter 11](../../spec/11-the-trace-and-conformance.md#save-and-restore-replays) define Save eligibility and replay parity. The shared replay driver attempts Save at eligible boundaries, checks `effects pending` where required, and preserves the original Group on refusal. Successful round trips use the Spec's Trace projection and Host-handle restrictions.

A finite case may end with suspended Runs or open Decisions. The [Trace invariant checker](src/oracles.ts) rejects duplicate Run and Decision terminal outcomes, resetting that accounting at explicit restores; it does not require all work to terminate within the generated input sequence.

Same-input dual-Core comparison uses complete Traces. Metamorphic comparisons have relation-specific projections: local renaming excludes the `identity`, `source`, `pos` and `fingerprint` fields, while save/restore replay excludes its injected records and normalizes save-attempt ids as chapter 11 specifies. Consult [the oracle implementation](src/oracles.ts) before adding a relation; raw Trace equality is not valid for every source or scheduling transformation.
