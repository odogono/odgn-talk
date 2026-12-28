# TS and tooling task navigation

Find your task's heading (`rg -n '^## ' impl/ts/NAVIGATION.md` lists them), then read the linked rules and tests. Read the
[implementation guide](README.md) when you need feature details or limitations.
List paths with `rg --files` in the relevant directory before opening files by
name. For domain terms, use [GLOSSARY.md](../../GLOSSARY.md); for rationale, use the
[ADR index](../../docs/adr/README.md).

All commands below run from the repository root; `lint`, `format:check` and
`check` exist only as root scripts. To measure a change against `origin/main`, run `bun run bench:compare [--filter <text>] [--node]`; to find hot spots, `bun run bench:profile <filter>` ([comparing](../../bench/README.md#comparing-a-branch-with-main), [profiling](../../bench/README.md#profiling)). See the
[Spec change-impact guide](../../docs/agents/spec-changes.md) when changing Data
Files, grammar, or lowering.

## Parsing and name/binding checks

- Implementation: [parser](src/parser.ts), [syntax tree](src/syntax.ts), [Selectors](src/selectors.ts), [checker](src/checker.ts)
- Conditional expressions ([ADR 0186](../../docs/adr/0186-conditional-expressions-use-prefix-if-then-else.md)): `ifExpression` in [parser.ts](src/parser.ts), `'IfExpression'` in [syntax.ts](src/syntax.ts), `'if-expr'` in [view.ts](src/view.ts) and [lowering.ts](src/lowering.ts)
- Text Pattern splicing and grouping ([ADR 0187](../../docs/adr/0187-text-patterns-splice-with-dollar-brace-and-group-with-parentheses.md)): `'splice'` in [lexer.ts](src/lexer.ts), `patGroup` / `patAtom` in [parser.ts](src/parser.ts), `'PatternGroup'` in [syntax.ts](src/syntax.ts), [view.ts](src/view.ts), [constructs.ts](src/constructs.ts), [canonical.ts](src/canonical.ts) and [machine.ts](src/machine.ts)
- Map literal shorthand and spread ([ADR 0189](../../docs/adr/0189-map-literals-take-shorthand-and-spread-entries-and-their-keys-stay-static.md)): `mapLiteral` in [parser.ts](src/parser.ts), the `'map'` entries (`key: null` for a spread) in [view.ts](src/view.ts), `mapLiteral` and `map-extend` in [lowering.ts](src/lowering.ts), `extendMap` in [operations.ts](src/operations.ts), `checkMap` in [constructs.ts](src/constructs.ts), open literals in [effects.ts](src/effects.ts); tests in [map-literals.test.ts](tests/map-literals.test.ts)
- A chunk index's minus by spacing ([ADR 0188](../../docs/adr/0188-spacing-decides-whether-minus-after-a-chunk-word-starts-an-index.md)): `spaceAfter` set in `tok` in [lexer.ts](src/lexer.ts), read by `startsIndex` in [parser.ts](src/parser.ts); tests in [parser.test.ts](tests/parser.test.ts)
- Reserved `from` Argument Label, prefix `wait from`/`when from`, `at` yielding in call arguments, parser hints and Lints ([ADR 0190](../../docs/adr/0190-from-is-a-reserved-argument-label-and-at-always-yields-to-labels-in-call-arguments.md)): `wait`, `atPath`, `labelled`, `endOfStatement`, `expectOf` and `event` in [parser.ts](src/parser.ts), `Wait` receiver checks in [checker.ts](src/checker.ts), `wait` in [view.ts](src/view.ts), `label-matches-unit` in [lint.ts](../../tooling/stack/src/lint.ts) and `unmatched-labelled-command` in [lint-bindings.ts](../../tooling/stack/src/lint-bindings.ts); tests in [parser.test.ts](tests/parser.test.ts), [argument-labels-operations.test.ts](tests/argument-labels-operations.test.ts) and [lint.test.ts](../../tooling/stack/tests/lint.test.ts)
- Postfix Function Value calls ([ADR 0197](../../docs/adr/0197-function-values-may-be-called-as-a-postfix-operation.md)): `'CallArgs'` in [syntax.ts](src/syntax.ts), `isCallOpen` / `postfixTail` / `postfixCall` in [parser.ts](src/parser.ts), `CallArgs` checks in [checker.ts](src/checker.ts), [control.ts](src/control.ts) and [suspension.ts](src/suspension.ts), `'call-value'` in [view.ts](src/view.ts) and [lowering.ts](src/lowering.ts), `attachLeft` in [format.ts](../../tooling/stack/src/format.ts); tests in [postfix-calls.test.ts](tests/postfix-calls.test.ts), [format.test.ts](../../tooling/stack/tests/format.test.ts) and [lsp.test.ts](../../tooling/stack/tests/lsp.test.ts)
- Map membership with `is in`, map iteration with `repeat for each`, and `repeat … counting i` ([ADR 0198](../../docs/adr/0198-maps-support-is-in-and-repeat-for-each-and-repeat-accepts-counting.md)): `'Counting'` in [syntax.ts](src/syntax.ts), [parser.ts](src/parser.ts) and [view.ts](src/view.ts), `loopBodies`/`loopPatterns` in [checker.ts](src/checker.ts), `bumpCount` in [lowering.ts](src/lowering.ts), map `member` in [operations.ts](src/operations.ts), map `iteratorOver`/`iteratorItem` in [machine.ts](src/machine.ts), `Counting` in [lint-idioms.ts](../../tooling/stack/src/lint-idioms.ts) and [lint-bindings.ts](../../tooling/stack/src/lint-bindings.ts); tests in [map-membership-iteration-counting.test.ts](tests/map-membership-iteration-counting.test.ts)
- Per-name `use` aliases ([ADR 0201](../../docs/adr/0201-use-aliases-attach-to-each-imported-name.md)): `'UseItem'` in [syntax.ts](src/syntax.ts), `useItem` / `use` in [parser.ts](src/parser.ts), `Use` and `clash` in [checker.ts](src/checker.ts), `importClashMessage` in [control.ts](src/control.ts) and [effects.ts](src/effects.ts), `UseItem` / `Use` in [view.ts](src/view.ts), and `usesDeclaration` in [session/host.ts](src/session/host.ts)
- Rules: [grammar](../../spec/02-grammar.md)
- Tests and cases: [parser tests](tests/parser.test.ts), [checker tests](tests/checker.test.ts)
- First check: `bun test impl/ts/tests/parser.test.ts impl/ts/tests/checker.test.ts`

## New top-level declaration

A declaration word such as `constant` or `shape` touches every stage; `rg -n -w "'constant'" impl/ts/src tools/grammar` finds each site to mirror.

- Parsing: `DECLARATION_WORDS` and the declaration's parse in [parser.ts](src/parser.ts), its node in [syntax.ts](src/syntax.ts), and the [reference parser](../../tools/grammar/parser.ts)
- Load checks: name roles and duplicate rules in [checker.ts](src/checker.ts); Library exports in [library.ts](src/library.ts)
- Lowering and runtime: [lowering.ts](src/lowering.ts), constants in [machine.ts](src/machine.ts), the encoded form in [binary-value.ts](src/binary-value.ts)
- Tooling views: the declaration node in [view.ts](src/view.ts), `:describe` in [describe.ts](src/session/describe.ts) and [host.ts](src/session/host.ts)
- Grammar cases: the spec PR stages cases the Cores can't parse yet in [staged.talk](../../tools/grammar/staged.talk); each Core PR moves them into [broken.talk](../../tools/grammar/broken.talk), which [syntax-fixtures.test.ts](tests/syntax-fixtures.test.ts) reads
- First check: `bun tools/grammar/check.ts && bun test impl/ts/tests/syntax-fixtures.test.ts impl/ts/tests/parser.test.ts impl/ts/tests/checker.test.ts`

## Lowering and execution

- Implementation: [lowering](src/lowering.ts), [machine](src/machine.ts) (including `steppedIteratorOver`/`steppedNext` for stepped integer Range loops, ADR 0200)
- Rules: [Abstract Machine and costs](../../spec/08-the-abstract-machine-and-the-cost-model.md)
- Tests and cases: [lowering tests](tests/lowering.test.ts), [disassembly cases](../../corpus/disassembly/)
- First check: `bun test impl/ts/tests/lowering.test.ts`

## Built-ins and instruction charging

- Implementation: `builtin` and its measures in [operations.ts](src/operations.ts), instruction payment in [machine.ts](src/machine.ts), generated evaluators in [costs.ts](src/costs.ts)
- Rules: [charging](../../spec/08-the-abstract-machine-and-the-cost-model.md#charging), [Built-in rates](../../spec/08-the-abstract-machine-and-the-cost-model.md#built-in-rates), [cost data](../../spec/data/costs.toml)
- Tests and cases: [Cost Model parity tests](tests/costs.test.ts), [Built-in cases](../../corpus/builtins/), [lowering tests](tests/lowering.test.ts)
- First check: `bun test impl/ts/tests/costs.test.ts && bun run corpus:run builtins`
- Stdlib Fuel: a stdlib edit that changes [the generated snapshot](../../tools/costs/stdlib-fuel.txt) changes the Cost Model. Regenerate it with `bun run stdlib-fuel:generate`, call the change out in the PR, and decide whether `costs.toml` needs a `[[change]]` entry.

## Recovery, cancellation cleanup and retained state

- Implementation: `Run.size`, `walkOfferScopes`, `lookupOffer`, `availableOffers`, and `payWithLookup` in [machine.ts](src/machine.ts), `offerArity` in [operations.ts](src/operations.ts), [recovery state](src/recovery.ts)
- Rules: [pending cleanup state](../../spec/08-the-abstract-machine-and-the-cost-model.md#pending-cleanup-state), [Offer availability](../../spec/07-libraries-and-the-standard-library.md#offer-availability), [ADR 0195](../../docs/adr/0195-recovery-offer-introspection-checks-arity-and-lists-active-offers.md)
- Tests and cases: [cancellation state tests](tests/recovery-cancellation-state.test.ts), [introspection tests](tests/recovery-introspection.test.ts), [nested accounting tests](tests/recovery-nested-accounting.test.ts), [snapshot tests](tests/recovery-snapshot.test.ts), [Recovery Offer cases](../../corpus/recovery-offers/)
- First check: `bun test impl/ts/tests/recovery-cancellation-state.test.ts impl/ts/tests/recovery-introspection.test.ts impl/ts/tests/recovery-nested-accounting.test.ts impl/ts/tests/recovery-snapshot.test.ts`

## Shapes and Shape checks

- Implementation: `decodeShape`, `shape.literal` and `shapeDiagnostics` in [capabilities.ts](src/capabilities.ts), `ShapeTerm` literals and `shapeQualifier` in [parser.ts](src/parser.ts) / [shapes.ts](src/shapes.ts), `check-kind` and `bad default` in [lowering.ts](src/lowering.ts) / [machine.ts](src/machine.ts), the `is a Shape` Built-in in [operations.ts](src/operations.ts), Clause Shape `mismatches` in [group.ts](src/group.ts)
- Rules: [Shape checks](../../spec/07-libraries-and-the-standard-library.md#shape-checks), [Shape declarations](../../spec/07-libraries-and-the-standard-library.md#shape-declarations), [Shapes at the boundary](../../spec/09-embedding.md#shapes), [ADR 0191](../../docs/adr/0191-shapes-accept-scalar-literal-values.md), [ADR 0192](../../docs/adr/0192-functions-may-require-a-shape-of-a-parameter.md)
- Tests and cases: [shape-checks.test.ts](tests/shape-checks.test.ts), [named-shapes.test.ts](tests/named-shapes.test.ts), [literal-and-parameter-shapes.test.ts](tests/literal-and-parameter-shapes.test.ts), [object-shapes.test.ts](tests/object-shapes.test.ts), [Clause Shape cases](../../corpus/fallback/clause-shapes/), [literal Shapes](../../corpus/builtins/literal-shapes/), [Parameter Shapes](../../corpus/functions/parameter-shapes/), [Shape checks of shared data stopping at the Fuel budget](../../corpus/limits/shared-shape-checks/)
- First check: `bun test impl/ts/tests/shape-checks.test.ts impl/ts/tests/literal-and-parameter-shapes.test.ts && bun run corpus:run fallback builtins/literal-shapes functions/parameter-shapes`

## Values and collections

- Implementation: [values](src/values.ts), [List storage](src/list-storage.ts), [Map storage](src/map-storage.ts), code-point ordering in `compareText` ([text.ts](src/text.ts))
- Rules: [Lists and maps](../../spec/03-values.md#lists-and-maps), [costs](../../spec/08-the-abstract-machine-and-the-cost-model.md)
- Tests and cases: [value tests](tests/values.test.ts), [persistent collection tests](tests/persistent-collections.test.ts)
- First check: `bun test impl/ts/tests/values.test.ts impl/ts/tests/persistent-collections.test.ts`

## Value Encoding

- Implementation: [`encodeValue`](src/encoding.ts), [`decodeValue`](src/readers.ts)
- Rules: [JSON and the Value Encoding](../../spec/09-embedding.md#json-and-the-value-encoding), [encoding cases](../../spec/11-the-trace-and-conformance.md#value-encoding-cases)
- Tests and cases: [value tests](tests/values.test.ts), `corpus/*/value-encoding/` cases
- First check: `bun test impl/ts/tests/values.test.ts`

## Scheduling and Capabilities

- Implementation: [Group](src/group.ts), [Capabilities](src/capabilities.ts)
- Ask Word ([ADR 0185](../../docs/adr/0185-an-operation-named-for-what-it-gives-is-asked-for.md)): the parser's `askTellRest` in [parser.ts](src/parser.ts), `wrong ask word` in `checkEffectCall` in [effects.ts](src/effects.ts), `ask` validation in `defineValueCapability` in [capabilities.ts](src/capabilities.ts); tests in [ask-word.test.ts](tests/ask-word.test.ts)
- Run Accounting ([ADR 0065](../../docs/adr/0065-run-accounting-is-returned-to-every-host.md), [ADR 0066](../../docs/adr/0066-fuel-measurements-follow-spawned-runs.md)): `RunAccountingTable` in [run-accounting.ts](src/run-accounting.ts) owns Run order, each Run's row, each root's Causal Work and discards, and change detection: `startRun`/`endRun`/`dropDelivery` as Runs and messages change, `flush` for the accounting tail. The Group's `census` counts its live Runs' Fuel and queued messages for it; tests in [run-accounting-table.test.ts](tests/run-accounting-table.test.ts) and [accounting.test.ts](tests/accounting.test.ts)
- Rules: [scheduling](../../spec/05-handlers-messages-and-scheduling.md), [embedding](../../spec/09-embedding.md)
- Tests and cases: [Group tests](tests/group.test.ts), [Capability tests](tests/capabilities.test.ts), [Scope tests](tests/scopes.test.ts)
- First check: `bun test impl/ts/tests/group.test.ts impl/ts/tests/capabilities.test.ts`

## Waits, suspending Calls and their abandonment

- Implementation: [the Wait table](src/waits.ts) (pending calls and replies, timers and their order, `wait for` waiters, Join settlement and cuts across `all`, `first of` and `each of`, abandonment with a reason, the awaited-call query, and save export/import), [Group](src/group.ts) (`suspended`, `settleReply`, `fireTimer`, `forgetWait`: scheduling and Trace writes including `mode=first`/`mode=each`), [Run](src/machine.ts) (`pendingCall`, `discard`, `abandonJoin`: the Run's own suspension and open Join). The ownership boundary follows [ADR 0105](../../docs/adr/0105-each-core-keeps-its-waits-in-one-wait-table-module.md).
- Rules: [Suspension Points](../../spec/05-handlers-messages-and-scheduling.md#suspension-points)
- Tests and cases: [Wait table tests](tests/waits.test.ts), [Group tests](tests/group.test.ts), [Capability tests](tests/capabilities.test.ts)
- Musical waits: `musicalWait` in [machine.ts](src/machine.ts) calls the Group's musical clock, a pending call with no deadline of its own; `musicalClockCapability` in [standard-capabilities.ts](src/standard-capabilities.ts) and the `musicalClock` option in [Group](src/group.ts) ([guide](README.md#musical-time), [musical wait tests](tests/musical-wait.test.ts), [`musical-time` cases](../../corpus/musical-time/))
- First check: `bun test impl/ts/tests/waits.test.ts impl/ts/tests/group.test.ts`

## Capability Scopes, Segment-bound effects and Coordinators

- Implementation: [Segment participant policy](src/segment-participant.ts), [Run enrollment and Scopes](src/machine.ts), [Scope declarations and Coordinator mapping](src/capabilities.ts)
- Rules: [Scopes and Segment-bound effects](../../spec/09-embedding.md#capability-scopes-and-segment-bound-effects), [worked examples](../../spec/embedding/scoped-effects.md)
- Tests and cases: [Segment effect tests](tests/segment-effects.test.ts), [Coordinator tests](tests/segment-coordinators.test.ts), [Scope conformance](tests/scoped-conformance.test.ts), [`effect-*` Capability cases](../../corpus/capabilities/)
- First check: `bun test impl/ts/tests/segment-effects.test.ts impl/ts/tests/segment-coordinators.test.ts`

## Script lifecycle and Grant release

- Implementation: Stop, revocation and Reload in [Group](src/group.ts), Run teardown in [machine](src/machine.ts)
- Rules: [Cancellation and Stop](../../spec/06-errors-and-limits.md#cancellation-and-stop), [Reload](../../spec/10-save-and-restore.md#reload), [Grant release hooks](README.md#grant-release-hooks)
- Tests and cases: [release tests](tests/grant-release.test.ts), [Reload tests](tests/reload.test.ts), [cancellation tests](tests/cancellation.test.ts), [Reload cases](../../corpus/reload/)
- First check: `bun test impl/ts/tests/grant-release.test.ts impl/ts/tests/reload.test.ts`

## Causal Work cancellation

- [Compare Causal Work cancellation across bindings](../../docs/handoffs/2596-causal-work-cancellation.md#implementations-and-tests)
- Follow `cancelCausalWork(ids)` in the [native Group](src/group.ts) and the [WASM Group](src/wasm/group.ts).
- Compare the [contract](../../spec/embedding/causal-work-cancellation.md) with the [binding tests](tests/cancel-causal-work.test.ts) and shared cases for [cancellation](../../corpus/cancellation/causal-work/) and [save and restore](../../corpus/save-restore/causal-work/).
- Check recipient ancestry after a detached send, the recorded input prefix in save format 8 and the surviving deadline after cleanup.
- First check for both backends: `bun run wasm:build && bun test impl/ts/tests/cancel-causal-work.test.ts`

## Batch Reload

- [Compare Batch Reload across bindings](../../docs/handoffs/2617-batch-reload.md#implementations-and-tests)
- For Trace replay, [readReloadScripts](src/readers.ts) preserves source scalars and [replayBatchReload](src/replay.ts) checks identities and order before publication. Run `bun test impl/ts/tests/replay-host.test.ts`.
- Start with [Group](src/group.ts) for `preflightReload`, `prepareReload`, `reloadAttempt` and `releaseReloadAttempt`. Follow [review](src/reload-review.ts) for findings and [coordination](src/batch-reload.ts) for `publish` and `abort`.
- [Automatic driving](src/driver.ts) defers wakeups through [the reservation](src/driver-deadline.ts). The [WASM Group](src/wasm/group.ts) delegates to [Batch Reload exchanges](src/wasm/batch-reload.ts). Check optional feature negotiation in [Session](src/wasm/session.ts) and deferred readiness in [WasmExchange](src/wasm/exchange.ts).
- Rules and usage are in the [contract](../../spec/embedding/batch-reload.md) and [Host guide](README.md#batch-reload).
- First check: `bun run wasm:build && bun test impl/ts/tests/batch-reload.test.ts impl/ts/tests/wasm-exchange.test.ts impl/ts/tests/embedding-api.test.ts`

## Public embedding API

For [Live Runs](../../spec/embedding/live-runs.md), keep the worker read independent of inspection and Trace. Compare [native](src/group.ts) and [WASM](src/wasm/group.ts) with the [shared tests](tests/live-runs.test.ts).

For [Broadcast drain Reports](../../spec/embedding/broadcast-drain.md), see the [binding notes](README.md#broadcast-recipients). Start at the `broadcast` case of [`TsGroup.applyInput`](src/group.ts) and [`checkDrains`](src/wasm/session.ts) in the WASM binding. Run `bun test tests/broadcast-drain.test.ts` with the WASM artifact built to check both Cores.

For [Target Holds](../../spec/embedding/target-holds.md) and [Target Retirement](../../spec/embedding/target-retirement.md), check callback admission, inspection and Save alongside the Group calls. Retirement enters through `group.retireTarget` ([group.ts](src/group.ts), [wasm/group.ts](src/wasm/group.ts)).

- Implementation: [declarations](../../spec/embedding/talk.ts); the `Core`, `Group` and `Script` interfaces both Cores implement in [embedding.ts](src/embedding.ts) ([ADR 0121](../../docs/adr/0121-ts-host-code-types-against-one-embedding-interface.md)), exported from [index.ts](src/index.ts) and [wasm/index.ts](src/wasm/index.ts)
- Rules: [Embedding](../../spec/09-embedding.md), [Public values](README.md#public-values)
- Tests and cases: [the API comparison](tests/embedding-api.test.ts) holds `embedding.ts` and the driver to `talk.ts`, as the [Go one](../go/internal/apicheck/api_test.go) does for `talk.go`, and fails when `index.ts` gains an export `wasm/index.ts` lacks, unless its TS-only list names it
- Combined admission/Pump: [native/WASM parity tests](tests/combined.test.ts); transferable codecs in [message-layer.ts](src/message-layer.ts), [Value tests](tests/binary-value.test.ts) and [frame tests](tests/request-pump-binary.test.ts). Browser interoperability: `bun impl/ts/tools/request-pump-browser.ts`.
- First check: `bun run typecheck && bun test impl/ts/tests/embedding-api.test.ts`

## The Zig reactor behind the embedding API

- Implementation: [`@northtalk/ts/wasm`](src/wasm/index.ts): the [Group](src/wasm/group.ts) facade, its [settlement and callback exchange](src/wasm/exchange.ts) (`WasmExchange`), the [guest conversation](src/wasm/session.ts) over `FrameTransport`, [Values crossing](src/wasm/codec.ts), [frames](src/wasm/wire.ts), the [JSON layout](src/wasm/envelope-json.ts) that writes Load and reads Inspect from the [generated catalogue](src/generated/envelope.ts) ([ADR 0183](../../docs/adr/0183-every-hosts-message-layer-codecs-are-generated-from-one-catalogue.md)), and the [WASI imports](src/wasm/reactor.ts) (`Reactor`, `FrameTransport`)
- Rules: [the message layer](../../spec/09-embedding.md#the-message-layer), [paused inputs](../../spec/embedding/paused-crossing-inputs.md), [ADR 0097](../../docs/adr/0097-browser-hosts-may-run-the-zig-reactor-through-the-ts-embedding-api.md), [the guide's differences](README.md#the-zig-reactor-in-a-browser)
- Tests and cases: [exchange unit tests](tests/wasm-exchange.test.ts) (`talk.wasm`-free), [parity tests](tests/wasm.test.ts), [core-switch example](examples/core-switch/), [Corpus replay](tools/wasm-corpus.ts), [browser figures](tools/wasm-browser.ts)
- First check: `bun run wasm:build && bun test impl/ts/tests/wasm.test.ts && bun impl/ts/tools/wasm-corpus.ts --quiet`
- Nothing rebuilds `.cache/zig-wasi/bin/talk.wasm`: after pulling or rebasing onto Zig changes, run `bun run wasm:build` again before trusting a WASM failure. The tests warn when it is missing or older than the Zig sources ([the shared lookup](tests/reactor-artifact.ts)).

## Host Manifest export

- Implementation: `exportManifest` and Operation data in [manifest.ts](src/manifest.ts), exported from [index.ts](src/index.ts)
- Rules: [Host Manifest format](../../spec/09-embedding.md#the-host-manifest-format)
- Tests and cases: [Manifest tests](tests/manifest.test.ts)
- First check: `bun test impl/ts/tests/manifest.test.ts`

## Stores

- Implementation: [`store` factory and `add`](src/store-capability.ts), [Store engine and backends](src/store/), [SQLite Store](src/sqlite/database.ts) and [its example](examples/store-sqlite/)
- Rules: [`store`](../../spec/07-libraries-and-the-standard-library.md#store), [ADR 0062](../../docs/adr/0062-a-store-key-is-reserved-while-a-segment-holds-an-uncommitted-write.md)
- Tests and cases: [store tests](tests/store.test.ts), [store test kit](../../corpus/store-kit/) and [its runner](tools/store-kit.ts), [Session Store tests](tests/session-store.test.ts)
- First check: `bun test impl/ts/tests/store.test.ts impl/ts/tests/store-kit.test.ts`

## `sqlite`

- Implementation: [`sqlite` factory and conversions](src/sqlite-capability.ts), [`node:sqlite` implementation and its Stores](src/sqlite/), [corpus runner Stubs](src/replay.ts)
- Rules: [`sqlite`](../../spec/07-libraries-and-the-standard-library.md#sqlite), [the factory](../../spec/09-embedding.md#the-sqlite-factory), [Stubs](../../spec/11-the-trace-and-conformance.md#stubs)
- Tests and cases: [factory tests](tests/sqlite-capability.test.ts), [`standard-sqlite*` cases](../../corpus/capabilities/), [sqlite test kit](../../corpus/sqlite-kit/) and [its runner](tools/sqlite-kit.ts), [Group tests](tests/sqlite-host.test.ts), [Node runs](tests/sqlite-runtimes.test.ts)
- First check: `bun test impl/ts/tests/sqlite-capability.test.ts impl/ts/tests/sqlite-kit.test.ts`

## `user`

- Implementation: [`user` factory and `choose` answer rule](src/user-capability.ts), [corpus runner Stubs](src/replay.ts)
- Rules: [`user`](../../spec/07-libraries-and-the-standard-library.md#user), [the factory](../../spec/09-embedding.md#the-user-factory)
- Tests and cases: [factory tests](tests/user-capability.test.ts), [`standard-user*` cases](../../corpus/capabilities/)
- First check: `bun test impl/ts/tests/user-capability.test.ts`

## `http`

- Implementation: [`http` factory, `invalid serve` and `invalid response` checks](src/http-capability.ts), [`fetch`'s request checks, URL normalization and answer checks](src/http-fetch.ts), [corpus runner Stubs](src/replay.ts)
- Rules: [`http`](../../spec/07-libraries-and-the-standard-library.md#http), [the factory](../../spec/09-embedding.md#the-http-factory)
- Tests and cases: [factory tests](tests/http-capability.test.ts), [`standard-http*` cases](../../corpus/capabilities/), including `standard-http-fetch*`
- First check: `bun test impl/ts/tests/http-capability.test.ts && bun run corpus:run capabilities/standard-http`

## HTTP router

- Implementation: [`@northtalk/ts/http`](src/http/router.ts), on `node:http`; [the `fetch` client](src/http/fetch.ts), on `node:http` and `node:https`
- Rules: [The HTTP router](../../spec/09-embedding.md#the-http-router), [HTTP Exchanges](../../spec/07-libraries-and-the-standard-library.md#http-exchanges), [Fetching](../../spec/07-libraries-and-the-standard-library.md#fetching)
- Tests and cases: [http kit](../../corpus/http-kit/) and [its runner](tools/http-kit.ts), [kit tests](tests/http-kit.test.ts), [Node runs](tests/http-runtimes.test.ts) of the kit and of [the fetch checks](tools/http-fetch-runtime.ts), [lifecycle tests](tests/http-host.test.ts), [fetch tests](tests/http-fetch-host.test.ts) against local HTTP and [TLS fixtures](tests/fixtures/http-tls/)
- First check: `bun test impl/ts/tests/http-kit.test.ts impl/ts/tests/http-host.test.ts impl/ts/tests/http-fetch-host.test.ts`

## Peer router

- Implementation: [`PeerRouter` and the `PeerLink` interface](src/peer.ts) (`@northtalk/ts/peer`, web-standard APIs only), [the MessagePort link](src/peer-message-port.ts), [the WebSocket link and `acceptWebSocket`](src/peer-websocket.ts), the Runner's `--listen ws://` server in [websocket-server.ts](../../tooling/cli/src/websocket-server.ts) and `closeOnTerminate` in [the worker supervisor](../../tooling/stack/src/worker-supervisor.ts), the Runner's TLS and loopback TCP link in [peers.ts](../../tooling/cli/src/peers.ts)
- Rules: [The peer router](../../spec/09-embedding.md#the-peer-router), chapter 12's Runner peers, [ADR 0165](../../docs/adr/0165-browser-hosts-carry-remote-sends-over-message-ports-and-websockets.md)
- Tests and cases: [peer kit](../../corpus/peer-kit/) and [its runner](tools/peer-kit.ts), [kit tests](tests/peer-kit.test.ts), [router over in-memory links](tests/peer-router-scenario.ts) (Bun and the CLI's Node check), [MessageChannel links](tests/peer-port-scenario.ts) (Bun and Node) and [a real Worker](tools/peer-port-browser.ts), [WebSocket links](tests/peer-websocket-scenario.ts) (Bun and Node), `verifyRunnerWebSockets` and [the chat example in Chromium](../../examples/peer-chat/browser-check.ts), [`peer` Capability tests](tests/peer-capability.test.ts), `verifyRunnerPeers` in [run-integration.ts](../../tooling/cli/tests/run-integration.ts)
- First check: `bun test impl/ts/tests/peer-kit.test.ts impl/ts/tests/peer-router.test.ts impl/ts/tests/peer-port.test.ts impl/ts/tests/peer-websocket.test.ts tooling/cli/tests/run-runtime.test.ts`

## Notification router

- Implementation: [router](src/notify/router.ts), [`Group.scriptNames`](src/group.ts)
- Rules: [Store Notifications](../../spec/09-embedding.md#the-notification-router), [ADR 0061](../../docs/adr/0061-host-notifications-share-routing-and-are-scoped-by-grant-bindings.md)
- Tests and cases: [router kit](../../corpus/notify-kit/) and [its runner](tools/notify-kit.ts), [kit tests](tests/notify-kit.test.ts), [Node runs](tests/notify-runtimes.test.ts), [real-Group tests](tests/notify.test.ts)
- First check: `bun test impl/ts/tests/notify-kit.test.ts impl/ts/tests/notify.test.ts`

## Real file cleanup and publication

- Implementation: [File Example Host](examples/files/)
- Rules: [file lifecycle examples](../../spec/embedding/scoped-effects.md#file-handle-cleanup)
- Tests and cases: [Temporary-file integration tests](examples/files/files.test.ts)
- First check: `bun test impl/ts/examples/files/files.test.ts`

## The contact import Example Host

- Implementation: [Example Host](examples/imports/), its [Script](examples/imports/import.talk) and [Library](examples/imports/importer.talk)
- Rules: [Recovery Offers](../../spec/04-expressions-and-statements.md#recovery-offers), [canonical Recovery Offers](../../spec/07-libraries-and-the-standard-library.md#canonical-recovery-offers)
- Tests and cases: [Host tests](examples/imports/imports.test.ts), [`imports-contacts` case](../../corpus/examples/imports-contacts/)
- First check: `bun test impl/ts/examples/imports`

## `autoDrive` and the webhook rules Example Host

- Implementation: [driver](src/driver.ts), [Example Host](examples/webhooks/)
- Rules: [Threads and the input queue](../../spec/09-embedding.md#threads-and-the-input-queue), [Example Hosts](../../spec/appendix-b-implementation-order.md#milestone-2-the-example-hosts)
- Tests and cases: [driver tests](tests/driver.test.ts), [Host and server tests](examples/webhooks/webhooks.test.ts), [`webhooks` case](../../corpus/examples/webhooks/)
- First check: `bun test impl/ts/tests/driver.test.ts impl/ts/examples/webhooks`

## `createGroup`, Handler and inline Grant Helpers

- Implementation: [shared Group Helper](src/group-helper.ts) (used by `/wasm`), [root wrapper with the default TS Core](src/create-group.ts), [plain-JS Handler calls](src/handlers.ts), [inline Grants](src/inline-grants.ts)
- Rules: [Driving a TS Group](../../spec/09-embedding.md#driving-a-ts-group), [ADR 0130](../../docs/adr/0130-ts-helpers-convert-plain-js-at-the-boundary.md)
- Tests and cases: [`createGroup` tests](tests/create-group.test.ts), [Handler Helper tests](tests/handlers.test.ts), [inline Grant tests](tests/inline-grants.test.ts), [embedding interface test](tests/embedding-api.test.ts)
- First check: `bun test impl/ts/tests/create-group.test.ts impl/ts/tests/handlers.test.ts impl/ts/tests/inline-grants.test.ts`

## Save and restore

- Older saves with stale Join Member Waits ([ADR 0216](../../docs/adr/0216-restore-repairs-stale-join-waits.md)) are repaired by [`repairJoinWaits`](src/group-restore.ts) after validation. See the [cross-Core restore tests](../ts/tests/wasm.test.ts) and [deadline Trace](../../corpus/suspension/join-block-deadline-resume/case.trace).
- Implementation: the shared binary format of [ADR 0144](../../docs/adr/0144-a-save-restores-on-either-core.md). [group-snapshot.ts](src/group-snapshot.ts) writes the Group's sections; [group-restore.ts](src/group-restore.ts) (`restoreGroup`, `readState`, `applyState`, `importWaits`, `inputOf`) rebuilds the Group on restore; [run-snapshot-validate.ts](src/run-snapshot-validate.ts) (`validateRunSnapshot`, `framesAt`) validates decoded Run frames and error controls before Host rebinding; [save-file.ts](src/save-file.ts) reads and writes a whole save's records: the section order, the tables later sections index, and every check that needs only the bytes (`openSave` is a restore's first pass, `values` its second, and `readRecords`/`writeRecords` serve tests and tools); [save-ancestry.ts](src/save-ancestry.ts) (`checkedAncestry`) validates Broadcast ancestry and reconstructs it for older saves; [save-runs.ts](src/save-runs.ts) converts a Run to its `run` record and back; [save-state.ts](src/save-state.ts) writes values and code positions, and [save-values.ts](src/save-values.ts) reads them; [save-records.ts](src/save-records.ts) is every record's bytes; [save-format.ts](src/save-format.ts) the primitives, frames and digests, on the incremental `Sha256` in [sha256.ts](src/sha256.ts); [save-marks.ts](src/save-marks.ts) the bookkeeping only a save reads; `RunAccountingTable`'s `exportSave`, `importSave`, `restoreRun` and `resetReported` in [run-accounting.ts](src/run-accounting.ts) the accounting section. [Group](src/group.ts) refuses a save, writes its Trace and delegates restore to `restoreGroup`. The boundary follows [ADR 0122](../../docs/adr/0122-the-ts-core-keeps-its-save-format-in-one-module.md) (amended by #2435 for `group-restore.ts` behind `GroupRestoreHost`).
- Comparing with Zig: `bun impl/ts/tools/save-compare.ts [--no-restore] [--cross] [--show] case …` replays cases on both Cores and diffs each save record by record; `--cross` restores each Core's saves on the other. The cross-Core replay, [cross-core.ts](tools/cross-core.ts) (`bun run corpus:cross`), is the check CI runs. Tests edit saves through [save-edit.ts](tests/save-edit.ts).
- Partial Restore ([ADR 0143](../../docs/adr/0143-a-restore-may-reload-only-the-scripts-whose-code-changed.md)): `restoreGroup` in [group-restore.ts](src/group-restore.ts) (invoked by `TsGroup.restore` in [group.ts](src/group.ts)) builds the `changed` set of Scripts whose code differs and fills `reloaded`; their Runs are read only to be discarded, and `reloadRestored` keeps their mailbox under `keepMailbox`, which `mailboxSize` counts toward the cap; the corpus's `> replace-library` input is in [replay.ts](src/replay.ts).
- Tests and cases: [save/restore tests](tests/save-restore.test.ts), [Partial Restore tests](tests/partial-restore.test.ts), [Partial Restore cases](../../corpus/save-restore/) (`partial-restore-*`)
- First check: `bun test impl/ts/tests/save-restore.test.ts`

## Sessions, Transcripts and CLI

- Implementation: [Setup and Group construction](src/setup.ts), [Session Host](src/session/host.ts), [observation](src/session/observe.ts), [`:describe`](src/session/describe.ts), [inspection](src/session/inspect.ts), [Transcript codec/replay](src/session/transcript.ts), [Session Driver](../../tooling/stack/src/session-driver.ts), [worker supervisor](../../tooling/stack/src/worker-supervisor.ts), [CLI](../../tooling/cli/)
- Rules: [sessions and tooling](../../spec/12-sessions-and-tooling.md), [Session observation](../../spec/session-observation.md)
- Tests and cases: [Session tests](tests/session.test.ts), [Transcript tests](tests/transcript.test.ts), [Session Driver tests](../../tooling/stack/tests/session-driver.test.ts), [worker supervisor tests](../../tooling/stack/tests/worker-supervisor.test.ts), [Session corpus](../../corpus/sessions/)
- First check: `bun test impl/ts/tests/session.test.ts impl/ts/tests/transcript.test.ts`
- Save diff: [`diff-save` and `dump-save`](../../tooling/stack/src/save-diff.ts) decode saves through the generated schema copy that `bun run lints:generate` writes from [save-format.toml](../../spec/data/save-format.toml); `bun test tooling/stack/tests/save-diff.test.ts`

## Formatting source

- Implementation: [Tooling formatter](../../tooling/stack/src/format.ts), [Compact formatter](../../tooling/compact/src/format.ts) (`formatCompact`), [CLI](../../tooling/cli/src/format.ts)
- Rules: [formatter](../../spec/12-sessions-and-tooling.md#the-formatter)
- Tests and cases: [Formatter tests and invariants](../../tooling/stack/tests/), [Compact formatter tests](../../tooling/compact/tests/format.test.ts), [CLI tests](../../tooling/cli/tests/)
- First check: `bun test tooling/stack/tests/format.test.ts tooling/compact/tests/format.test.ts`

## Lints and CLI advice

- Implementation: [Lint engine](../../tooling/stack/), [CLI](../../tooling/cli/)
- Rules: [Lints](../../spec/12-sessions-and-tooling.md#lints)
- Tests and cases: [Lint fixtures](../../tooling/stack/tests/lint.test.ts), [CLI tests](../../tooling/cli/tests/cli.test.ts)
- Recovery Offer Lints ([#2473](https://github.com/odogono/odgn-talk/issues/2473)): `offer-arity` and `unknown-offer` in [lint-offers.ts](../../tooling/stack/src/lint-offers.ts), reading `OfferIndex.forCatch` and `recoveryCatchIn` from [offers.ts](../../tooling/stack/src/offers.ts); the workspace adds them and `missing-variant` with `addLibraryLints` in [lsp/offers.ts](../../tooling/stack/src/lsp/offers.ts)
- `unreachable-catch` ([#2474](https://github.com/odogono/odgn-talk/issues/2474)): a catch after a same-`try` catch-all, in [lint-catches.ts](../../tooling/stack/src/lint-catches.ts), reusing `tryParts` from [offers.ts](../../tooling/stack/src/offers.ts)
- `missing-variant` ([#2633](https://github.com/odogono/odgn-talk/issues/2633), [#2639](https://github.com/odogono/odgn-talk/issues/2639)): a `match` that misses a Variant, a Tag or a literal of a Literal Union, and its quick fix, in [lint-variants.ts](../../tooling/stack/src/lint-variants.ts), tested in [lint-variants.test.ts](../../tooling/stack/tests/lint-variants.test.ts)
- Linting files together ([#2640](https://github.com/odogono/odgn-talk/issues/2640)): `lintWorkspace` in [lint-workspace.ts](../../tooling/stack/src/lint-workspace.ts), called by the CLI's `lintFiles` in [lint.ts](../../tooling/cli/src/lint.ts), which decides which files are Libraries
- First check: `bun test tooling/stack/tests/lint.test.ts`

## Editor language server

- Implementation: [LSP entry](../../tooling/stack/src/lsp.ts), [features](../../tooling/stack/src/lsp/features.ts), [Compact LSP](../../tooling/stack/src/lsp/compact.ts) (`analyzeCompactSource`, `compactCompletion`, `compactHover`, `compactDefinition`), [workspace analysis and `WorkspaceSnapshot` queries](../../tooling/stack/src/lsp/workspace.ts), [senders and implementors](../../tooling/stack/src/lsp/messages.ts), [Manifest](../../tooling/stack/src/lsp/manifest.ts), [Operation dictionary](../../tooling/stack/src/dictionary.ts), [stdio CLI](../../tooling/cli/src/lsp.ts)
- Rules: [LSP](../../spec/12-sessions-and-tooling.md#the-lsp), [Host Manifest](../../spec/09-embedding.md#the-host-manifest-format)
- Recovery Offers ([#2472](https://github.com/odogono/odgn-talk/issues/2472)): `OfferIndex` and `tryParts` in [offers.ts](../../tooling/stack/src/offers.ts) work out what each function and Handler can make through its calls by name; `declarationOffers`, `catchAllHover` and `offerCompletion` in [lsp/offers.ts](../../tooling/stack/src/lsp/offers.ts) add them to hover and to `choose offer` / `offerAvailable("…")` completion; tests in [offers.test.ts](../../tooling/stack/tests/offers.test.ts)
- Reachable Operations ([#2634](https://github.com/odogono/odgn-talk/issues/2634)): `reachableFrom` in [reachable.ts](../../tooling/stack/src/reachable.ts) follows calls from the Core's `operationUses` and says what it can't follow; `reachableText` and `fallbackHover` in [lsp/reachable.ts](../../tooling/stack/src/lsp/reachable.ts) add it to hover; tests in [reachable.test.ts](../../tooling/stack/tests/reachable.test.ts)
- Ask Word ([ADR 0185](../../docs/adr/0185-an-operation-named-for-what-it-gives-is-asked-for.md)): `to`/`for` completion, the Ask Word rewrite on accepting an Operation and the `wrong ask word` quick fix in [features](../../tooling/stack/src/lsp/features.ts); the spelled call in the [Operation dictionary](../../tooling/stack/src/dictionary.ts); the Manifest's `ask` in [Manifest](../../tooling/stack/src/lsp/manifest.ts); the editor applying the rewrite in [completion.ts](../../tooling/editor/src/completion.ts)
- Per-name `use` aliases ([ADR 0201](../../docs/adr/0201-use-aliases-attach-to-each-imported-name.md)): per-`UseItem` `targetKey`, completion suppression after `as `, and `importClashActions` (`Rename import with 'as'` quick fix) in [features](../../tooling/stack/src/lsp/features.ts)
- Stepped Range loops ([ADR 0200](../../docs/adr/0200-repeat-for-each-can-walk-an-integer-range-by-a-signed-step.md)): `by` completion in [features](../../tooling/stack/src/lsp/features.ts), `iterate-by` pass estimation in [fuel.ts](../../tooling/stack/src/fuel.ts), `everyOf` stepped-loop guard in [lint-bindings.ts](../../tooling/stack/src/lint-bindings.ts), and the `suggest-range-loop` rewrite to `by` (`rangeLoop`, `stepOf`) in [lint-idioms.ts](../../tooling/stack/src/lint-idioms.ts)
- Tests and cases: [Language-feature tests](../../tooling/stack/tests/lsp.test.ts), [stdio fixture workspace](../../tooling/cli/tests/lsp-runtime.test.ts)
- First check: `bun test tooling/stack/tests/lsp.test.ts`

## Published editor (`@northtalk/editor`)

- Implementation: [public entry](../../tooling/editor/src/index.ts) (`northtalk()`, `northtalkCompact()`, the extensions an embedding app adds; `diagnosticsSpec()`, which sets its check results), [highlighting](../../tooling/editor/src/language.ts), [Compact highlighting](../../tooling/editor/src/compact-language.ts), [theme](../../tooling/editor/src/theme.ts), [diagnostics](../../tooling/editor/src/diagnostics.ts), [build](../../tooling/editor/tools/package/build.ts) and [published manifest](../../tooling/editor/tools/package/manifest.ts)
- Rules: [ADR 0182](../../docs/adr/0182-northtalk-editor-publishes-framework-free-codemirror-extensions.md), [npm README](../../tooling/editor/tools/package/README.md), [releasing](../../docs/agents/commits.md#when-a-changelog-fragment-is-needed)
- Tests and cases: [editor tests](../../tooling/editor/tests/), [tarball check](../../tooling/editor/tools/package/check.ts) and its [consumer](../../tooling/editor/tools/package/consumer/)
- First check: `bun test tooling/editor/tests`; after `bun run --cwd impl/ts build`, `bun run --cwd tooling/editor build && bun run --cwd tooling/editor package:check`

## VS Code and Cursor extension

- Implementation: [grammar generator](../../tooling/vscode/tools/grammar.ts) → [TextMate grammar](../../tooling/vscode/syntaxes/northtalk.tmLanguage.json) and [Compact TextMate grammar](../../tooling/vscode/syntaxes/northtalk-compact.tmLanguage.json), [LSP client](../../tooling/vscode/src/extension.ts)
- Rules: [extension guide](../../tooling/vscode/README.md), [LSP](../../spec/12-sessions-and-tooling.md#the-lsp)
- Tests and cases: [grammar tests](../../tooling/vscode/tests/grammar.test.ts)
- First check: `bun test tooling/vscode/tests`

## Running a Script file

- Implementation: [Script Runner](../../tooling/cli/src/run.ts), dispatched from [the CLI](../../tooling/cli/src/main.ts), over [`newDrivenGroup`](src/driver.ts) and [the HTTP router](src/http/router.ts); experimental Compact (`.nt`) transpilation via [`@northtalk/compact`](../../tooling/compact/src/index.ts) (`transpile`, `mapGeneratedPosition`) and [`transpileFile`](../../tooling/cli/src/transpile.ts)
- Rules: [The Script Runner](../../spec/12-sessions-and-tooling.md#the-script-runner), [ADR 0126](../../docs/adr/0126-a-northtalk-command-given-a-file-runs-it-as-a-script-runner.md), [CLI guide](../../tooling/cli/README.md#running-a-script), [Compact grammar sketch](../../tooling/compact/GRAMMAR.md)
- Tests and cases: [Runner checks shared by Bun and Node](../../tooling/cli/tests/run-integration.ts), [Compact tests](../../tooling/compact/tests/), [the HTTP example](../../examples/http/hello.talk)
- First check: `bun run --cwd tooling/compact test && bun test tooling/cli/tests/run-runtime.test.ts`

## Testing user Scripts

- Implementation: [Test runner](../../tooling/cli/src/test.ts) over the public Group API; [Property Tests](../../tooling/stack/src/property-test.ts), whose `Draws` makes and replays choices and whose `runTrials` runs the Trials and finds the Reduced Input
- Rules: [Testing Scripts](../../tooling/cli/README.md#testing-scripts), [ADR 0056](../../docs/adr/0056-user-scripts-are-tested-by-a-black-box-test-script.md), [ADR 0215](../../docs/adr/0215-a-test-handler-that-draws-values-is-a-property-test.md)
- Tests and cases: [CLI tests](../../tooling/cli/tests/cli.test.ts), [Property Test reports and replay](../../tooling/cli/tests/property-tests.test.ts), [Generators and reduction](../../tooling/stack/tests/property-test.test.ts), [the worked example](../../examples/property-tests/)
- First check: `bun test tooling/cli/tests/cli.test.ts tooling/cli/tests/property-tests.test.ts tooling/stack/tests/property-test.test.ts`

## Live debugging

- Implementation: [Group debug controller and `evaluate()`](src/group-debug.ts) (`createDebugController`, `advanceDebugPump`), [Tooling API](../../tooling/stack/src/debug.ts), [Bun CLI](../../tooling/cli/src/debug.ts)
- Rules: [Debugger](../../spec/12-sessions-and-tooling.md#the-debugger), [Core hooks](README.md#tooling-debug-hooks)
- Tests and cases: [Live debugger tests](../../tooling/stack/tests/debug.test.ts), [Compact debugger tests](../../tooling/stack/tests/debug-compact.test.ts), [Trace parity](../../tooling/stack/tests/debug-corpus.test.ts), [CLI tests](../../tooling/cli/tests/debug.test.ts)
- First check: `bun test tooling/stack/tests/debug.test.ts`
- Recovery Pause and Debugger Choice ([ADR 0196](../../docs/adr/0196-the-debugger-may-choose-a-recovery-offer-at-an-uncaught-error.md)): `Run.recoveryPause` and `activeOffers` in [machine.ts](src/machine.ts), `pauseOn({ recoveryPause })`, `chooseOffer`, `unwind` and `replayChoices` in [debug.ts](src/debug.ts), `declaresOffers` in [group.ts](src/group.ts), the `debugChoice` option of `replayTrace` in [replay.ts](src/replay.ts); tests in [recovery-debug.test.ts](../../tooling/stack/tests/recovery-debug.test.ts); the Session REPL's `:choose` and `:unwind` and the listing in [session/recovery.ts](src/session/recovery.ts) and [the Session Host](src/session/host.ts), tested in [Session tests](tests/session.test.ts)

## Trace replay debugging

- Implementation: [Shared replay driver](src/replay.ts), [Tooling API](../../tooling/stack/src/debug.ts), [Bun CLI](../../tooling/cli/src/debug-replay.ts)
- Rules: [Debugger](../../spec/12-sessions-and-tooling.md#the-debugger), [Stubs](../../spec/11-the-trace-and-conformance.md#stubs)
- Tests and cases: [Navigation tests](../../tooling/stack/tests/replay-debug.test.ts), [Trace and Transcript parity](../../tooling/stack/tests/replay-debug-corpus.test.ts)
- First check: `bun test tooling/stack/tests/replay-debug.test.ts`

## northtalk.org (`tooling/site`)

- Implementation: [published files](../../tooling/site/src/sources.ts), [link rewriting](../../tooling/site/src/rewrite.ts), [Starlight config](../../tooling/site/astro.config.mjs), [Worker](../../tooling/site/src/worker.ts)
- Workshop offline use and saved drafts: [service worker](../../tooling/site/src/workshop/sw.ts) `installServiceWorker`, [its file list](../../tooling/site/tools/workshop-offline.ts) `collect`, [registration](../../tooling/site/src/workshop/offline.ts) `registerOffline`, [storage](../../tooling/site/src/workshop/storage.ts) `migrate` and `createStore`; [unit tests](../../tooling/site/tests/offline.test.ts) and `bun run --cwd tooling/site test:offline` after a build
- Rules: [site guide](../../tooling/site/README.md), [ADR 0140](../../docs/adr/0140-northtalk-org-is-one-cloudflare-worker-deployed-from-ci.md), [ADR 0204](../../docs/adr/0204-the-workshop-stays-in-the-site-until-another-host-needs-its-parts.md) (the Workshop stays in the site)
- Tests and cases: [rewrite tests](../../tooling/site/tests/rewrite.test.ts); `bun run --cwd tooling/site build` fails on a broken link
- Workshop release checks: [browser walkthrough](../../tooling/site/tests/workshop.browser.ts), `bun run --cwd tooling/site test:workshop` after a build
- First check: `bun test tooling/site/tests`

## Folio (`tooling/creative`)

- Implementation: [Folio task map](../../tooling/creative/NAVIGATION.md): Play Session, Project model, assets, Message Box, windows, Host Manifests, offline; on the [shared editor](../../tooling/editor/src/editor.ts) and its [LSP worker](../../tooling/editor/src/lsp.worker.ts)
- Rules: [Folio guide](../../tooling/creative/README.md), [#154](https://github.com/odogono/odgn-talk/issues/154), [ADR 0041](../../docs/adr/0041-authored-projects-are-separate-from-temporary-play-state.md)
- Tests and cases: [editor tests](../../tooling/editor/tests/), [Folio tests](../../tooling/creative/tests/), [browser suites](../../tooling/creative/README.md#browser-test-suites)
- First check: `bun test tooling/editor/tests tooling/creative/tests`

Folio's [build instructions](../../tooling/creative/NAVIGATION.md#running-and-testing)
cover its Preact JSX configuration and the app and browser-test bundles.

## Differential fuzzing

- Implementation: [Fuzzer](../../tooling/fuzz/) over the [shared replay driver](src/replay.ts), with the [Zig worker](../zig/src/corpus/fuzzworker.zig); [Schedule Model](../../tooling/fuzz/src/schedule-model.ts), run by `bun run fuzz schedules`
- Rules: [ADR 0009](../../docs/adr/0009-twin-cores-held-to-bit-for-bit-parity.md), [research](../../docs/research/differential-fuzzing.md)
- Tests and cases: [Fuzzer tests](../../tooling/fuzz/tests/), [replay Host tests](tests/replay-host.test.ts)
- First check: `bun test tooling/fuzz/tests`

## Benchmark page and Payload

- Implementation: [page renderer](../../bench/ts/src/html.ts), [report](../../bench/ts/src/report.ts), [Payload measurement](tools/payload.ts), [workflow](../../.github/workflows/bench-page.yml)
- Rules: [ADR 0054](../../docs/adr/0054-benchmarks-live-outside-the-cores-and-only-advise-the-cost-model.md), [the benchmark page](../../bench/README.md#the-benchmark-page)
- Tests and cases: [page tests](../../bench/ts/tests/html.test.ts), [Payload tests](tests/payload.test.ts)
- First check: `bun test bench/ts/tests impl/ts/tests/payload.test.ts`

## Generated tables

- Implementation: [syntax generator](../../tools/syntax/generate.ts), [Unicode generator](../../tools/unicode/generate.ts) → [generated TS](src/generated/)
- Rules: [Data File index](../../spec/README.md#data-files)
- Tests and cases: [syntax fixtures](tests/syntax-fixtures.test.ts), [Cost Model compiler tests](../../tools/costs/compile.test.ts), [Unicode tests](tests/unicode.test.ts)
- First check: `bun run syntax:check`

The parsers and compiler under root `tools/` check the Spec; the Core implementation is under `impl/ts/src/`. Follow the table's Spec links for rules and each chapter's ADR links for rationale. Generated tables are updated through their generators.

Multiline Entry collection, input while the session sleeps and wake scheduling live in the [Session Driver](../../tooling/stack/src/session-driver.ts), used by [CLI repl.ts](../../tooling/cli/src/repl.ts); editor highlighting lives in the [shared editor's language.ts](../../tooling/editor/src/language.ts). Corpus selection lives in [tools/corpus.ts](tools/corpus.ts), with Trace execution in [tools/trace-case.ts](tools/trace-case.ts) and Transcript execution in [tools/transcript-case.ts](tools/transcript-case.ts); use `bun run corpus:run sessions` for the Session cases. A new corpus case must also pass the Go gate; follow [the corpus guide](../../corpus/README.md#adding-a-case). Fixtures both Cores read, such as Declaration Documentation, live in [impl/testdata/](../testdata/).

These checks start the feedback loop; use the implementation guide and CI workflows for broader validation before completing a change.
