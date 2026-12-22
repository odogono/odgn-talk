# Batch Reload for [#2617](https://github.com/odogono/odgn-talk/issues/2617)

## Delivery boundary

- **Required base** — the commit introducing [ADR 0213](../adr/0213-batch-reload-preserves-every-live-run.md)
  and the [Batch Reload contract](../../spec/embedding/batch-reload.md)
  on `docs/grill-issue-2617`, or its merge into `main`. The starting revision
  [c0656f137](https://github.com/odogono/odgn-talk/commit/c0656f1373c249b302c98e27a3b8eb86acaf745b)
  alone lacks the design. Read the [embedding rules](../../spec/09-embedding.md#batch-reload),
  [Reload](../../spec/10-save-and-restore.md#reload) and
  [Trace exceptions](../../spec/11-the-trace-and-conformance.md#what-is-recorded-and-when).
- **Implemented** — the specification, ADR, glossary, acceptance plan,
  [native TypeScript operations](../../impl/ts/README.md#batch-reload), shared
  TS interface and [`reload busy` Host error](../../spec/data/host-errors.toml).
  The [Zig Core, C API and reactor](../../impl/zig/README.md#batch-reload) support review, preparation, resolution and recovery.
  The [TypeScript WASM adapter](../../impl/ts/src/wasm/batch-reload.ts) uses the negotiated operations and refuses Batch Reload on older reactors.
  The [Elixir owner](../../impl/elixir/README.md#batch-reload) and
  [Go binding](../../impl/go/README.md#batch-reload) expose the same operations.
  Elixir pins [reactor 0.44.0](https://github.com/odogono/odgn-talk/releases/tag/reactor-v0.44.0).
- **Completed** — on 2026-12-20, [published-package checks](https://github.com/odogono/odgn-talk/issues/2617#issuecomment-7894263719)
  passed for TypeScript 0.20.0, Go v0.14.0 and Elixir 0.7.0. The maintainer
  [approved the fourteen envelope vectors and both Trace expectations](../reviews/batch-reload/README.md)
  the same day.
- **Host responsibilities** — keep the Host's World transaction,
  policy checks and external input buffer in the [consumer](https://github.com/odogono/odgn-ecs/issues/80).
  A Group replacement via Restore cannot preserve the original caller.

## Implementations and tests

Shared cases cover [buffered prompt](../../corpus/reload/batch-reload-prompt/) and [two publications before Restore](../../corpus/save-restore/batch-reload/). Look for `batch-reload` in the replay code.

| Binding | Entry point | Focused tests | Shared Trace replay |
| --- | --- | --- | --- |
| TS native | [`preflightReload`](../../impl/ts/src/group.ts) | [Group](../../impl/ts/tests/batch-reload.test.ts) | [TS runner](../../impl/ts/src/replay.ts) |
| TS/WASM | [`preflightReload`](../../impl/ts/src/wasm/group.ts) | [Group](../../impl/ts/tests/batch-reload.test.ts) after `bun run wasm:build` | [TS runner](../../impl/ts/src/replay.ts) |
| Zig/C | [`talk_preflight_reload`](../../impl/zig/src/batch_api.zig) | [Core](../../impl/zig/src/machine/batch_reload_test.zig), [C Host](../../impl/zig/tests/talk_h_test.c) and [reactor](../../impl/zig/src/message/message_test.zig) | [Zig runner](../../impl/zig/src/corpus/talk_replay.zig) |
| Go | [`PreflightReload`](../../impl/go/batch_reload.go) | [Group](../../impl/go/batch_reload_test.go) and [Pool](../../impl/go/driver/pool_test.go) | [Go runner](../../impl/go/internal/corpus/execution.go) |
| Elixir | [`preflight_reload/2`](../../impl/elixir/lib/north_talk.ex) | [NorthTalk](../../impl/elixir/test/batch_reload_test.exs) | No corpus runner |

## Implementation and verification

1. **Native TS and shared API.** The [Group operations](../../spec/embedding/batch-reload.md#group-operations)
   in [talk.ts](../../spec/embedding/talk.ts) and the [shared interface](../../impl/ts/src/embedding.ts)
   have [binding tests](../../impl/ts/tests/batch-reload.test.ts) for direct Groups,
   the driver, original promises, AbortSignals, task completions and explicit
   refusal on older WASM reactors. Keep reads independent of declaration and answer flushes.
2. **Zig Core, C and reactor.** Reserve installation, completion and
   resolution capacity before acknowledging preparation. Include the
   decision frame itself, release exchanges, Trace delivery, Reports and
   final reply. Exercise a capped allocator even after another Group has
   used the remaining memory. Pair [C declarations](../../impl/zig/include/talk.h)
   with exports, ownership rules and API checks. Negotiate
   `batch-reload-v1` only with the complete behaviour, including guest
   destruction and independent Group progress.
3. **TS/WASM and Elixir.** Run the same public scenarios against the
   supporting reactor. Use separate exchanges across the Host transaction.
   Preserve deferred Operation references until buffer ownership transfers.
   Suppress scheduled work before calling Pump. Keep other Groups on an
   Elixir owner responsive. Test a replacement caller recovering the id
   after the first process dies. Check guest allocations after explicit
   close. Update the pinned reactor and verify its digest.
4. **Go and shared replay.** The [Go declarations](../../spec/embedding/talk.go)
   and implementation support Batch Reload. TS, TS/WASM, Zig/C and Go over
   Zig replay the two shared cases above. Cross-Core replay checks Restore
   in both directions.
5. **Release verification.** Record the first supporting reactor, digest,
   binding versions and test revisions in the issue. Run the prompt scenario
   against the packaged TS and Elixir bindings and their pinned reactors.
   Verify an older reactor explicitly refuses the new operation while
   ordinary calls still work.

### Executable declarations and Data Files

Follow the [Spec change-impact guide](../agents/spec-changes.md). Land these
changes with the consumers that check them.

- Use the [wire operations](../../spec/embedding/batch-reload.md#wire-operations)
  and generated records from [envelope.toml](../../spec/data/envelope.toml).
  Keep JSON and negotiated binary callback coverage alongside binding tests
  for missing support, malformed replies and resource failures.
- The [publication input](../../spec/embedding/batch-reload.md#trace-and-replay)
  in [corpus.toml](../../spec/data/corpus.toml) carries ordered replacements.
  Preserve exact nested sources and check all code identities before publication.
  Reuse the existing recorded prefix and per-Script outputs. No new save
  section, opcode, grammar production or Cost Model change is needed.

## Acceptance

### Original caller across failure and retry

Load `doors`, `weather` and `prompt` in that order. Give the first two
Scripts replaceable sources. Let a Request to `prompt` suspend on a Host
Operation and keep a second Run waiting on a deadline. Retain the original
caller, Delivery id, Operation and pending handle where available. Queue
messages with distinct arguments. Run once with the answer still held by
the Host and submit it only after resolution. Run again with the answer
already admitted to NorthTalk between two queued messages. Include a Request
already in a changed Script's mailbox and check its original caller too.
Exercise manual driving first, then automatic driving with controlled wakeups.

1. Change `doors` and supply invalid `weather` source. Verify the diagnostic
   and unchanged code, variables, queues, subscriptions and pending results.
2. Correct the source, prepare, simulate definite World rollback and abort.
   Check no release hook, answer drain, reply, clock read or timer firing.
3. Prepare the same plan with a fresh id and publish after confirmed commit.
   Publish a second compatible edit before the next Pump. Verify the new
   Handlers see the messages in order, carried and added variables have the
   expected values and the second Run keeps its original deadline.
4. Pump normally. Observe exactly one result at the original caller, one
   Host Operation invocation and no duplicated answer, cancellation or
   external effect. Compare the next random draw, budgets, counters and
   unaffected work with an uninterrupted control. A matching Report alone
   cannot establish caller identity.

### Adversarial cases

Run with tracing on and off. Use binding tests for observables outside the
Trace and shared cases for replayable behaviour.

| Scenario | Expected observation |
| --- | --- |
| Valid initialiser, forbidden `random`, then an initialiser that raises | Check isolated evaluation in Preflight and preparation, no evaluation on publication, no Script Fuel, allocation charges or Clock reads, and ordinary load diagnostics. |
| Bad later initialiser or kept mailbox over cap | No earlier publication, release, id consumption or leaked staging. Retry immediately. |
| Comment edit with a Live Run in another Handler | Refuse the batch. Cover each Live Run status, held work and a cancellation awaiting drain. |
| Same code, omitted Script, stopped Script, duplicate or unknown name | Leave matches and omissions alone. Refuse changed stopped Scripts and invalid names. Exercise an empty reservation too. |
| Retained closure in another Script or nested capture | Warn with location and Home Script. A queued invocation before or after drain blocks replacement. |
| Health changes from 63 to 57 during review | Carry 57. A new warning, changed dependency or affected Run instead returns `stale`. |
| Replace a retained closure at the same path, then add one at another path | Same Home Script and path keep the warning matched. A new path makes the plan stale. |
| Lose a `stale` preparation reply | Query reports an unknown attempt. Reuse that id with a fresh plan. After success and release, reuse fails. |
| Original Request signal fires while reserved | Buffer `cancel-delivery` once. Refuse explicit `CancelRun` and `CancelCausalWork` with `reload busy`. Check each [admission rule](../../spec/embedding/batch-reload.md#while-reserved) on both publication and abort. |
| Release hook throws or submits new work | Invoke once per Grant in order. Refuse new admission with `reload busy`. Publish exactly once. |
| Answer, failure, cancellation or deadline arrives while reserved | Preserve arrival order and original deadlines. No silent loss, automatic Pump error or early settlement. |
| Lost caller reply before or after resolution | Recover by id. Repeat the same decision, reject the opposite one, retire the released id and reject delayed reuse. |
| Unknown World outcome, then caller death | Keep the Group reserved. Another Group can Pump. Resolve explicitly or destroy and free host and guest staging. |
| Failure injected at every allocation boundary | Fail before preparation succeeds or complete resolution with reserved resources. No partial publication. |
| Save and replay across two publications before drain | Refuse Save while reserved. Record pending inputs once, one input per nonempty change and ordered outputs. Compare post-resolution execution and fingerprints across Cores. |
