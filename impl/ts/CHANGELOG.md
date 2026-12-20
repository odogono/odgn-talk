# Changelog

Notable implementation changes are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), with an Unreleased
section for work awaiting a release. Language and Cost Model versions are
tracked separately in the Spec's Data Files.

## [Unreleased]

## [0.20.0] - 2026-12-20

### Added

- **spec:** Trace replay now verifies Script order and code identities before applying a Batch Reload, preserving queued inputs across publication and Restore.
- **spec:** Specify how a Host can replace several Scripts atomically while preserving every Live Run and the original callers of outstanding Requests.
- **ts:** Native TypeScript Hosts can atomically reload Scripts while preserving Live Runs and original callers, and queued messages now retain the arguments and limit overrides supplied at admission.
- **ts:** TypeScript WASM Hosts can prepare, publish, abort and recover Batch Reloads on supporting reactors while keeping outstanding callers and queued answers intact.

### Fixed

- **spec:** A `wait for` test now runs within what its waiting Run has left of Fuel per Run and Allocation per Run. A test that can't cover a charge faults the waiting Run at its wait instead of letting it overspend, and saves move to format 9 (#2618).

## [0.19.0] - 2026-12-18

### Added

- **ts:** TS/WASM requires reactor 0.43.0 or a compatible build that negotiates `broadcast-drained-v1` before Group creation or Restore.
- **spec:** Hosts receive a `broadcast drained` Report listing the Delivery ids each Broadcast or Broadcast Decision created in Script load order, including an empty list when no Script qualified.

## [0.18.0] - 2026-12-17

### Added

- **ts:** Use `group.cancelCausalWork(ids)` between Pumps to cancel queued messages, suspended Runs and descendants across Scripts while preserving unrelated waits and their deadlines.
- **ts:** Use `group.liveRuns()` to read unfinished Runs and their Targets without changing the Trace. TS/WASM needs reactor 0.42.0 for both calls.
- **spec:** Both Cores read save formats 1–8. New saves use format 8 to preserve Broadcast ancestry and recorded inputs. Older readers cannot open them.

## [0.17.0] - 2026-12-17

### Added

- **spec:** Specify Target Retirement, which lets a Host cancel a Target's work and dispose it permanently: later Script and Host sends are refused, while surviving Runs read its properties as Nothing and its Elements as an empty collection.
- **ts:** Hosts can retire a Target once rollback is impossible: later sends to it fail with `target retired`, while surviving Runs read its properties as Nothing and its Elements as an empty collection, across Save and Restore (save format 7).

### Fixed

- **spec:** A save taken while a Host Delivery or Request is still queued now round-trips: saving the restored Group before its next Pump gives the same bytes and State Fingerprint on both Cores (#2582).

## [0.16.0] - 2026-12-16

### Added

- **ts:** Hosts can hold, release and cancel work for one Target and preserve holds across Save and Restore.
- **spec:** The embedding specification defines how Hosts can hold, release or cancel work for one Target while other Targets keep running.

## [0.15.0] - 2026-12-15

### Added

- **spec:** A fire-and-forget Operation may now be declared Segment-bound, and the standard `timer` factory takes an optional Segment Coordinator, so a timer scheduled in a Segment that rolls back is discarded with it whichever call came first (#2556).

## [0.14.0] - 2026-12-15

### Breaking

- **spec:** Unify Text Pattern splicing on `${expr}` and make non-empty `(…)` the sole grouping syntax inside `<…>`, removing nested `<…>` grouping and the `< <` leading-group rule (ADR 0187, #2442).
- **spec:** A `-` after a chunk word, `element` or `elements` starts a negative index only when written as a minus sign, with a space before and none after, so `line - 1` and `element - 1` subtract from a variable while `line -1 of report` is still a chunk (#2443).
- **spec:** Make unary minus bind looser than exponentiation so `-2 ^ 2` evaluates to `-4` while negative exponents such as `2 ^ -3` remain valid (#2447).
- **spec:** Reserve `from` as an Argument Label across Handlers, Operations and `wait` events, move `wait`/`when` event senders to prefix `wait from <sender> for <event>` and `when from <sender>: <event>`, and make `at` always yield to Argument Labels directly in Command Call and Operation call arguments (ADR 0190).
- **spec:** Activate language 1.0-rc.6 for the syntax changes since rc.5, keeping provisional Cost Model 0 (#2548). Code identities and Group Fingerprints change, so recompile Libraries and regenerate pinned identities; Text Pattern groups, chunk-index minus spacing, unary minus with `^`, `from` and `at` in call arguments, `counting` chunk indices and trailing `use … as` aliases must be rewritten as chapter 0 describes, and a 1.0-rc.5 save is a mismatch.
- Implement ADR 0188 in the TS and Zig Cores and the Go embedded reactor: a `-` after a chunk word, `element` or `elements` starts an index only with a space before and none after, so `line - 1` subtracts (#2443).
- **spec:** Specify map membership with `is in`, map iteration with `repeat for each` yielding `{key, value}` entries, and `repeat … counting i` pass counters (ADR 0198). Adding `counting` to the FOLLOW set means unparenthesized chunk indices named `counting` (`item counting of xs`) now require parentheses (`item (counting) of xs`).
- **spec:** Allow per-name `as` aliases in `use` lists (`use pad, trim as tidy from text`) and remove the trailing `use x from lib as y` spelling (ADR 0201).
- **tools:** Remove the `beginner` and `standard` Lint Profiles, the Advanced Construct tags and the `advanced-construct` and `prefer-explicit-end` Lints: each Lint now has one level for everyone, so the suggestion hints such as `suggest-range-loop` show by default, and `northtalk lint --profile` and the `northtalk.profile` setting are gone (ADR 0202, #2519).

### Added

- **ts:** Add non-normative parser error hints for labels at end of line, chunk words before labels, Unit-named labels after numbers, and trailing `wait for … from` (ADR 0190).
- **spec:** The Standard Library documents a canonical Recovery Offer vocabulary (`skip`, `useValue(value)`, `stop`, and `retry`), declares each export's offers in `stdlib.toml`, and adopts Recovery Offers across `list.{filter, map, reduce, group, partition}`, `map.mapValues`, `json.{encodeJson, applyPatch}`, and `text.format`, with `encodeJson` adding optional `value` to `not encodable` errors (ADR 0194).
- **spec:** Add an optional `arity` parameter to `offerAvailable(textName, arity = nothing)` and a new `availableOffers()` Built-in returning active Recovery Offers in the current recovery's bounded failure chain as `[{name, arity}]` maps, across the Spec and both Cores (ADR 0195).
- **spec:** Specify parenthesised immediate `ask` expressions (`(ask g to/for op args)`) as a `Primary` that leaves `it` unchanged and reuses the existing `ask` instruction (ADR 0193).
- **spec:** Specify prefix conditional expressions (`if <Expression> then <Expression> else <Expression>`) with whole-expression precedence, mandatory `else` and existing branch/jump lowering (ADR 0186).
- **ts:** The TS debugger can stop at a Recovery Pause when an Error is about to end a Run while Recovery Offers are still eligible, and lets you choose an offer with arguments or unwind, recorded as a replayable `debug-choice` Host Input (#2480).
- **ts:** Add `declaresOffers()` to the TS Core's Group, which says whether loaded code or a Library it links declares a Recovery Offer, so a debugging Host can wait to make its debug controller until a Recovery Pause could come (#2482).
- **spec:** Specify scalar literal-value Shapes (`{literal: v}`, ADR 0191) and `function` Parameter Shapes (`is a S` with `bad default` checking, ADR 0192).
- **ts:** Implement scalar literal-value Shapes (`shape.literal`, `{literal: v}`, ADR 0191) and `function` Parameter Shapes (`check-kind`, `bad default`, ADR 0192) in the TS Core.
- **spec:** Map literals take the shorthand `{name}` and the spread `{...m}`, a new `map-extend` instruction joins a spread, and `offer` is a bare map key, displayed bare, like every other Reserved Word (ADR 0189).
- **ts:** Implement map literal shorthand, spread and bare `offer` keys (ADR 0189) in the TS Core.
- **spec:** Specify postfix calls on any Function Value expression (ADR 0197), including chained calls (`multiplier(3)(14)`), parenthesised callees (`(the transform of rule)(v)`), possessive callees (`rule's transform(v)`), and `Name`-rooted `Postfix` call statements.
- **spec:** Add racing (`wait for first of`) and settled (`wait for each of`) Joins with `{ok: true, value}` / `{ok: false, error}` outcome maps, member Result Targets, and the `no winner` error code across the Spec, TS Core, Zig Core, and tooling, bumping the save format to version 4 while keeping v1–v3 saves readable (ADR 0199).
- **ts:** The Session REPL lists the eligible Recovery Offers at a Recovery Pause and takes a Debugger Choice with `:choose <offer>(<arg>, …)` or declines with `:unwind`, and `northtalk debug` gains the same commands with `:recovery on|off` (#2481).
- **spec:** Allow `repeat for each` to walk an integer Range by a signed nonzero integer `by` step (ADR 0200), advancing the save format to version 5.
- **ts:** Implement prefix conditional expressions (`if … then … else …`, ADR 0186) in the TS Core.
- **ts:** Implement map membership with `is in`, map iteration with `repeat for each` yielding `{key, value}` maps, and `repeat … counting i` pass counters in the TS Core and tooling (ADR 0198).
- **ts:** Implement postfix calls on Function Value expressions (ADR 0197) in the TS Core, formatter, and LSP, including chained calls (`multiplier(3)(14)`), parenthesised and possessive callees, and `Name`-rooted `Postfix` call statements.

### Fixed

- **spec:** A named Shape now reads the Shapes it names from their Constants instead of copying their data, so a Script whose Shapes repeatedly name earlier ones lowers to a number of instructions linear in its source rather than exponential (#2216).
- **ts:** TypeScript now iterates integer Ranges exactly beyond 2^53 positions, even when the full length exceeds 34 digits.
- **ts:** Defer a cancelled Run's cleanup start until its next turn and save pending cancellations under `cancelled`, so saving and restoring a Run cancelled before its cleanup turn no longer fails with `invalid save`.
- **ts:** Stop a `conforms`, `check` or `explain` call, and so a Clause or Parameter Shape test, once its Fuel charge can no longer be covered, so Shape data or values built from shared Constants fault quickly instead of walking every shared copy first; charges and the Trace are unchanged (#2523).
- **spec:** `http.respond` now refuses a header name that isn't an HTTP token, a header value with a control character or padding, and the framing headers the Host writes (`content-length`, `transfer-encoding`, `connection`, `keep-alive`, `trailer`, `upgrade`) with `invalid response`, and the native Runner never writes such a header to the socket.
- **ts:** Reject non-string `detail` values returned by Segment lifecycle hooks in `@northtalk/ts/wasm`, matching the TS Core.
- **spec:** A call that breaks its Operation's mode is still checked for its argument count, labels and argument Shapes, and a `use` line reports every diagnostic an imported Library's call would get, each naming its call site, on both the TS and Zig Cores.

## [0.13.0] - 2026-12-01

### Breaking

- **spec:** Activate language 1.0-rc.5 for the Ask Word, keeping provisional Cost Model 0 (#2384). Code identities and Group Fingerprints change, so recompile Libraries and regenerate pinned identities; `ask clock to now` and the other Operations named for what they give are now spelled `ask clock for now`, and a 1.0-rc.4 save is a mismatch.
- **tools:** The LSP offers `to` or `for` after an `ask`'s receiver, rewrites the Ask Word to the one the accepted Operation declares, spells hovers with it and offers a quick fix for `wrong ask word`, and Folio's `transport.tempo`, `harness.page` and `harness.property` are now asked `for`, so a Folio Project that asks them `to` must be rewritten (#2390).
- **spec:** An Operation named for what it gives is asked with `for`, as in `ask clock for now`: an Operation Declaration may declare `ask: "for"`, the Standard Capabilities' noun Operations (`clock.now`, `calendar.today`, `store.keys` and others) now do, and writing the other word is the load error `wrong ask word` (ADR 0185).
- **ts:** The TS Core parses `ask … for`, reports `wrong ask word` when a call writes the word its Operation doesn't declare, accepts `ask: "for"` in `defineCapability`, declares it on the Standard Capabilities' noun Operations, and writes save format 3, which still reads versions 1 and 2 (ADR 0185).
- **zig:** The Zig Core parses `ask g for op`, reports `wrong ask word` when a call writes the other word than its Operation declares, and carries an Operation's `ask: "for"` through `talk_operation`, `talk_operation_check`, `define-capability`, `compile-library`, the Group Fingerprint, the Host Manifest and save format 3, which still reads versions 1 and 2 (ADR 0185).

## [0.12.0] - 2026-11-30

### Breaking

- **spec:** Activate language 1.0-rc.4 for Paths, keeping provisional Cost Model 0 (#2364). Code identities and Group Fingerprints change, so recompile Libraries and regenerate pinned identities; an error's `path` field is now a Path, and a 1.0-rc.3 save is a mismatch.
- **spec:** Specify Paths: a `path` value kind written as Path Literals such as `/reviews/2/reviewerName`, read and written with `x at p`, and matched with Path Patterns such as `when /customer/tier is "gold"` (#2365). Error `path` fields and `pointerPath` now give a Path, so code that reads either as a list writes `err's path as list` or `pointerPath(t) as list`.
- **ts:** The TS Core runs Paths: Path Literals such as `/reviews/${i}/rating`, `x at p` reads and writes, Path Patterns, and a `path` kind that Hosts build with `path([...])`, read with `asPath()`, and pass as `{"$path": [...]}` or binary item `0x11`. Saves are now format 2, which still reads format 1 saves, and error `path` fields are Paths, so a Host reading one as a list reads `asPath()` (#2366).

## [0.11.0] - 2026-11-20

### Added

- **ts:** `group.libraries()` returns the Group's Libraries in the order they were added, including the dependants a `:library replace` recompiled, so a Host can save and restore with them (#2347).

### Fixed

- **ts:** A Session `:restore` straight after `:save` is now full when a `:library replace` recompiled the Libraries that import the replaced one, instead of refusing as `save mismatch` (#2348).

### Performance

- **ts:** Build the TS Group's Run reports by assigning fields instead of spreading objects, making `messaging/sends`, `messaging/parents` and `messaging/joins` about 10–12% faster on Bun (#2235).

## [0.10.0] - 2026-11-19

### Breaking

- **zig:** Give every Zig load diagnostic and syntax error an end position, the exclusive end of the token it is reported at, in `talk_diagnostic`'s `end_line`/`end_col`, the `load error` and `analyze-*` replies' `endLine`/`endCol`, and the Trace's `diag … end=`. `talk_diagnostic` grows, so a C Host built against an earlier `talk.h` must be rebuilt.

### Added

- **ts:** The TS Core gives every load diagnostic an end position, `endLine` and `endCol`, so a Host can mark the whole token it is reported at, and the Trace writes it as `end=` on each `diag` record.

### Fixed

- **ts:** The TS Session Host no longer records an empty `setup` envelope, and replays a Transcript without one as having no object bindings. `:clock advance` refuses a negative duration even when it rounds to nothing.

### Performance

- **ts:** Hash code identities about twice as fast, taking about 10% off each small-Script Load on Bun and all of the regression since ADR 0132 on Node (#2230).

## [0.9.0] - 2026-11-16

### Added

- **ts:** `zoneRules(zone, from, until)` builds Zone Rules from the runtime's `Intl` zone data, for `toCivil` and `toInstant` to convert in a named zone without a Grant.
- **ts:** The TS Core's `toCivil` and `toInstant` convert in a named time zone given Zone Rules.
- **spec:** `toCivil` and `toInstant` convert in a named time zone without a Grant, given Zone Rules that the Host builds from its zone data.

## [0.8.0] - 2026-11-13

### Added

- **spec:** Let an Elixir Host check a value against a Shape with `NorthTalk.conforms/3` and `NorthTalk.explain/3`, through a new `explain` message (#2197).
- **spec:** Let a Host load a Script with `forbidSuspension`, so that any possible Suspension Point in it is the load error `can't suspend here`.
- **spec:** Let a Host check a value against a Shape it built, with `conforms` and `explain` in the TS, Go and C embeddings; `explain` gives the `explain` Built-in's report (#2195).
- **ts:** The TS Core takes `forbidSuspension` at Load, refuses any possible Suspension Point in such a Script as `can't suspend here`, and keeps the option through Reload, Extend, Library replacement and restore.

### Fixed

- **spec:** Say that `sqlite busy` and `store busy` can arise without a Fuel Slice when Groups sharing a database or Store are pumped at the same time, as a multi-tenant Go server does.
- **ts:** A peer router whose `dial` rejects now fails `reach` with `bad address` and a waiting send with `send failed` (reason `unreachable`) at once, and drops a `post` quietly, instead of leaving an unhandled rejection and a Script waiting out its MaxWait (#2210).
- **ts:** The TS peer router now withdraws a Script's exposures when it stops, its owner Object is disposed, or its `peer` Grant is revoked or disabled, so a stopped Script's names are free again and Remote Sends to it fail as `not exposed` (#2211).
- **ts:** Shape checks (`conforms`, `explain` and Host checks) no longer throw a TypeError when a value holds the same part both directly and inside another of its parts (#2209).

### Performance

- **ts:** Make collection-heavy Runs faster by caching each Value's logical size on the Value itself rather than in WeakMaps, and by counting map keys' UTF-8 bytes without encoding them.
- **ts:** Read a Library's exports from its declaration headers without converting its bodies, making the LSP's edit-and-reanalyse cycle about 9× faster (#2221).
- **ts:** Decode a Shape's data once and reuse it, rather than on every `conforms`, `check`, `explain` or Clause Shape test, with Fuel and the Trace unchanged: `core/shapes` runs about 24% faster and `messaging/shape-sends` about 13% faster (#2196).
- **ts:** Make Runs that roll back while Host Inputs queue up about 1.8× faster, by counting urgent inputs instead of rescanning the queue on every turn.

## [0.7.0] - 2026-11-06

### Breaking

- **repo:** A Library replacement can keep every reloaded importer's mailbox, as a Reload's `keepMailbox` does: the kept messages go to the new code and count toward each Script's Persistent State cap, and the Trace's `replace-library` record writes `mailbox=keep`. In TS pass `replaceLibrary(library, carry, { keepMailbox: true })`, in Go `ReplaceLibrary(l, carry, ReloadOptions{KeepMailbox: true})`, and on the message layer `keepMailbox` on `replace-library`. In C, `talk_replace_library` now takes a `const talk_reload_options *` before `reports`; pass `NULL` to keep the old behaviour. Folio's Library Punch In now keeps its importers' mailboxes (#1951).

### Added

- **spec:** A labelled Operation call may leave out an Optional argument along with its label, which then arrives as Nothing, and `on` and `with` may be Argument Labels, so `loop "bd hh" with {gain: 0.5}` and `loop "c3" on bass with {gain: 0.5}` call the same Operation (ADR 0160).
- **ts:** Add the optional `peer` Standard Capability to the TS Core: `peerCapability` and the Core-fixed `peerKind`. A `send` to a Peer is a Remote Send through the Script's one `peer` Grant (`post`, or `call` with `and wait`), with `expose`, `unexpose`, `reach` and `caller`, and Peers that travel inside Remote Sends (#1972). The Conformance Corpus gains `peer/` cases and a `caller` key on `deliver` and `request` lines for a Remote Send's Caller Identity (#1971).
- **spec:** Add the syntax error `reserved word`. A Reserved Word where a Name belongs, such as `put x into wait` or `on go end`, is now reported at the word, and the message says which word is reserved, instead of a generic `unexpected token` that `put 1 into replace` used to report at the end of the line (#2089).
- **spec:** A Reserved Word used as a Whose Key, as in `every item of xs whose end > 1`, now raises the syntax error `reserved word` at the word instead of `unexpected token` (#2095).
- **spec:** Add the syntax error `repeat with`. HyperTalk's counted loop, `repeat with i from 1 to n` or `repeat with i = 1 to n`, is now reported at `with`, and the message says to write `repeat for each i in 1..n`, instead of an `unexpected token` at `i` that pointed at `repeat 3 times` (#2097).
- **ts:** The TS Session Host adds Scripts beside the Session Script with `:script add <name> <path>`, reached by message and kept by `:save` and `:restore`; `:runs` and `:mailbox` list their Runs too (ADR 0170, #2124).
- **spec:** A Trace explains why no Handler Clause matched: the `run` record of a Run that ended `unhandled`, or that the Fallback Handler took, carries `mismatches`, with each named clause's reason (`arity`, `pattern`, `shape` or `guard`) and, for a Clause Shape, what `explain` gives. It's built only while tracing and charges nothing (ADR 0172, #2148).
- **ts:** The TS Core writes `mismatches` on the `run` record of a Run no named clause matched: why dispatch skipped each named clause (`arity`, `pattern`, `shape` with its `explain` report, or `guard`). It's built only while tracing and charges nothing (ADR 0172, #2149).
- **spec:** Specify Clause Shapes: `on handle inv is an Invoice` skips the clause unless the argument fits the kind or named Shape, exactly as the same test at the start of its Guard would (ADR 0171).
- **spec:** Add the Musical Units `bar` and `beat`, so `wait 8 bars` waits until the Host's Transport reaches the 8th bar line, and add the frequency Units `Hz` and `kHz` and the pitch-interval Units `cent`, `semitone` and `octave` (ADR 0166, #2063).
- **spec:** Specify named Shapes: `shape Invoice is {type: text, amount: GBP, ref: optional text}` declares a Constant holding Shape data, and `msg is an Invoice` tests a value against it as `conforms` does (ADR 0168).
- **ts:** Export `operationDeclarations`, which builds the `declarations` `compileLibrary` needs from CapabilityDefs, so a Host can compile a Library that calls a Capability without rebuilding them by hand (#1936).
- **spec:** An Exposed Script can ask `caller` for the Caller Identity its Host vouches for, so a server knows who made a Remote Send (ADR 0154). Peers can now travel inside Remote Sends, and holding one is permission to send to it. `expose` gives a Peer, and without a name makes an unnamed exposure that only that Peer reaches, which a Script can hand out as a reply-to or push channel (ADR 0155). The Cores and Hosts implement both in later releases.
- **ts:** Let a page's Group and a Web Worker's Group, or two workers, send to each other's Peers: `messagePortLink` in `@northtalk/ts/peer` carries Remote Sends over a `MessagePort`, a `Worker` or a worker's `self`, and `WorkerSupervisor.closeOnTerminate` fails a terminated worker's pending calls as `unreachable` (#2037).
- **spec:** Scripts can send messages to Scripts in other Groups, on the same Host or another machine, with the ordinary `send` and `send … and wait`, through Peers from the new optional `peer` Standard Capability (ADR 0153). The Cores and Hosts implement it in later releases.
- **ts:** Add `@northtalk/ts/peer`: a `PeerRouter` that holds a Host's exposures and carries Remote Sends over any link that moves whole frames, using only web-standard APIs so it runs in browsers, workers, Bun and Node. The Script Runner's TLS and loopback TCP now plug into it as one such link (#2036).
- **ts:** Let a browser Script reach a server's exposures and hand it Peers to push to: `webSocketLink` and `acceptWebSocket` in `@northtalk/ts/peer` carry Remote Sends over a WebSocket on which each end proves its key, and the TS Runner's `--listen ws://HOST:PORT` accepts them. The chat example in `examples/peer-chat` shows both ends (#2038).
- **ts:** The TS Core runs Clause Shapes: `on handle inv is an Invoice` skips the clause unless the argument fits the kind or named Shape, and `is not a` in a head is the load error `negated shape` (ADR 0171, #2136).
- **ts:** Let a TS Group take a musical clock, made by `musicalClockCapability` and passed as the `musicalClock` option, so a Script's `wait 8 bars` or `wait 2 beats` ends when the Host's Transport reaches that line. Without one, such a `wait` raises `no musical time`. A Musical Unit inside a Compound Unit, such as `1 bar / 1 min`, now raises `incompatible units`, and `exportManifest` writes `musicalTime: true` for a Host that keeps musical time (ADR 0166, #2064).
- **ts:** The TS Core loads named Shapes: `shape Invoice is {type: text, amount: GBP, ref: optional text}` declares a Constant holding the Shape's data, Libraries can export one, and `msg is an Invoice` tests a value as `conforms(msg, Invoice)` does. A malformed declaration is the load diagnostic `bad shape` (ADR 0168).

### Fixed

- **ts:** A Request whose Run ends `errored` now rejects with `send failed` carrying the Run's `error` map beside its `reason`, as the Zig Core does, so a Remote Send to a TS Runner's Script that throws brings back the thrown error (#2008).

### Performance

- **ts:** Compute fractional Numbers with small coefficients without BigInt on the TS Core: add, subtract and compare at equal exponents, multiply, and exact division. `numbers/add` runs about 45% faster, `numbers/multiply` about 55–60% and `numbers/divide` 25–40% (#1938).
- **ts:** Run Map writes to a key the Map already has, and calls to a Script's own Handler, on the TS Core's fast path, and keep that path compiled on Bun when a Script first reaches one of its cases late: on Bun, `macro/game-tick` runs about 12% faster, `collections/map-update` about 10% and `macro/transform` about 21%; Node is unchanged (#1939).

## [0.6.0] - 2026-11-01

### Added

- **spec:** Let a Host give a Host Object its parent when it makes it, so a Script that gets a freshly made object from a Host function and sends to it in the same Run reaches the parent's Owning Script (ADR 0152).
- **ts:** Let `group.object(kind, id, native, { parent })` give a Host Object its parent when it is made, so a Host that makes Handles lazily inside a Pump can route a Script's send to the new object in the same Run (ADR 0152).
- **ts:** `@northtalk/ts/wasm` Groups take `group.object(kind, id, native, { parent })` too, now that the Zig reactor supports it (ADR 0152).

### Fixed

- **ts:** Report `unhandled`, with no Delivery id, when a Script sends to an object with no Owning Script on its Message Path or its message climbs past the last one, as the Zig Core does (#1875).

## [0.5.1] - 2026-10-31

### Added

- **spec:** Scripts can make HTTP requests with `http`'s new `fetch` Operation, which gives the whole response as `{status, headers, body}` from an origin the Grant allows (ADR 0151). The Cores and Hosts implement it in later releases.
- **spec:** Add bit Built-ins, `bitAnd`, `bitOr`, `bitXor`, `bitNot`, `bitShiftLeft`, `bitShiftRight`, `bitRotateLeft`, `bitRotateRight`, `bitCount` and `bitTest`, on whole numbers from 0 to 2^64 − 1 (#1852, ADR 0149).
- **ts:** The TS Core implements the ten bit Built-ins, `bitAnd` to `bitTest`, on whole numbers from 0 to 2^64 − 1, with a shared Corpus case for their examples, errors and the PCG32 output step (#1854).
- **ts:** Add `@northtalk/ts/lean`, which registers no stdlib Library. A Host registers the ones its Scripts use from `@northtalk/ts/stdlib/<name>` with `registerStdlib`, and a bundler drops the rest. This cuts a minimal browser Host from 206,643 to 188,172 bytes gzipped (#1856).
- **ts:** Let Scripts make HTTP requests with `http`'s `fetch` on the TS Core. The Core checks the request and normalizes its URL, and checks the Host's answer. `@northtalk/ts/http` gains `createHttpFetch`, also offered by `createHttpHost({ fetch })`, a `node:http`/`node:https` client that allows no origin unless its binding names exact origins or allows any. It doesn't follow redirects or decompress, bounds the response, verifies TLS and aborts abandoned calls. `httpCapability` now takes the server Operations, `fetch`, or both, and `respond` refuses header names repeated in different cases. The Script Runner fetches from any origin (#1868).

### Performance

- **ts:** Skip rendering Host delivery Trace lines when the Group has no `trace` sink, and remember Values already found to reach no Function, so delivering a large unchanged argument each tick costs far less (#1857).

## [0.5.0] - 2026-10-30

### Added

- **spec:** Specify a `keepMailbox` restore option: with `'reload changed'`, a Partial Restore keeps each changed Script's mailbox, so queued messages go to the new code and their senders go on waiting (#1821).
- **ts:** `RestoreOptions.keepMailbox` keeps each changed Script's mailbox in a Partial Restore: its messages go to the new code, a Request's sender goes on waiting for the reply, and the kept messages count toward the Persistent State cap. A live `reload` with `keepMailbox` now counts its kept messages toward the cap too, as the Zig Core does (#1823, #1835).

## [0.4.0] - 2026-10-29

### Breaking

- **ts:** `@northtalk/ts` saves are no longer JSON: `save()` writes the binary save format both Cores share (chapter 10, ADR 0144), so a TS save restores on the Zig Core and a Zig save on the TS Core. Saves written by earlier versions are refused as `invalid save`. A stale Function Value's documentation now survives a restore only in a Session, which keeps it by code unit (#1722).
- **spec:** SQLite charges `perStep` Fuel before every statement step instead of `max × perRow` up front. `sqliteCapability(impl, costs, perStep)` in TS and `Core.SqliteCapability(impl, costs, perStep)` in Go pass `query` and `change` a `beforeStep` callback, which every `SqliteImpl` must call once immediately before each step, the completion check and the probe past `max` included, propagating its refusal without stepping; the `node:sqlite` and Go drivers do. `query` is metered `read-only` and `change` `segment-bound`, so a refused step writes `charge-refused=yes`. Corpus setup takes `perStep`, and `perRow` is refused (#1795).

### Added

- **spec:** Report `unit without number` instead of `unexpected token` when a Unit follows a name or a bracketed expression, as in `wait tick s`. A Unit can only follow a number, so the message suggests `tick as s`, `tick * 1 s` or putting the Unit in the Constant.
- **ts:** Add `group.stateFingerprint()` and `core.stateFingerprint(save)` to the TS Core, so a Host can tell whether two saves hold the same state even though each save's bytes differ (#1697).
- **ts:** The TS Core's `restore` accepts `onMismatch: 'reload changed'`. When the only mismatch is Script code, it continues the Scripts whose code matches and rebuilds each changed Script from its new code with its Script Variables carried over, as a Reload would. `RestoreResult.reloaded` and the Trace `restore` record (`mode=partial`, `reloaded=[…]`) list the rebuilt Scripts (#1707).
- **ts:** The TS Core accepts Operation `metering` declarations and lets a suspending `read-only` call queue `call.requestCharge(fuel)`, settled by the next Pump as accepted, limit or inactive, with the same Trace as the Zig Core. Issued calls keep their eligibility and the request counter across saves, and a pending metered call or unresolved request refuses Save with `effects pending`. Late answers to ended calls are recorded and ignored (#1748).
- **spec:** A Session can make charge requests: `:mock <capability>.<operation> suspending read-only` defines a metered mock, and `:charge <call> <fuel>` queues a request for its pending call and pumps, in the TS, Zig and Go REPLs. The Zig Core now writes a refused charge request before the next Host Input record, as the TS Core does (#1795).
- **ts:** A metered Operation whose callback has a `charge` refused now writes `charge-refused=yes` in its `call` record after the accepted `charged`, as the Zig Core does (#1795).
- **spec:** A save taken after a reissue records the reissued call: its `now` is the Clock reading of the Pump that reissued it, and its `charged` is the Fuel its reissued `Start` charged (#1781).
- **ts:** The TS Core's debug controller can `evaluate` a Handler body in a paused Run's Script, seeing a chosen frame's locals read-only and writing Script Variables, without touching the Trace (#1769).
- **ts:** Add the TS Core's codec for the save format both Cores share: its primitives, header, section frames and digests, and an incremental SHA-256. Saves don't use it yet.

### Fixed

- **ts:** An error inside a Join's body that runs a `finally` block in the Join's frame, then is caught outside the body, now abandons the Join's pending members, as the Zig Core does (#1742).
- **ts:** In the TS Core, a Run unparked by a `queued` clause goes on in a new Segment, so its later Segment ids and saves match the Zig Core's.
- **ts:** Declare the TS `sqlite` Capability's errors with their catalogue fields, as the Zig Core does, so a save that holds a `sqlite` Grant restores on either Core instead of failing with `save mismatch` (#1751).
- **spec:** Write a charge request refused while another is still queued after that request, in the order the Host made the calls, so a Trace with an overlap refusal replays in every Core (#1807).
- **ts:** Make `call.charge(fuel)` follow the Metered Operations rules on every call the TS Core makes, as the Zig Core already does. An amount that isn't a whole number of Fuel, such as `-5` or `1.5`, is now `invalid value` instead of being accepted. Once a charge is refused, later charges in the same callback are refused too, instead of a smaller one getting through. A call reissued after restore draws on the Cleanup Budget while its Run is cancelling.
- **ts:** List a `try`'s Unwind Table entries after those of a `try` inside its catch handler or its `finally` block, as chapter 8 orders them and the Zig Core does. This changes TS disassembly only (#1738).
- **ts:** When an error escapes a Recovery policy, run the policy's own `finally` blocks and the failure's retained cleanup before searching outward from the catching `try`, as chapter 6 says and the Zig Core does. A Guard on an outer catch now sees what those blocks wrote, and the Fuel follows (#1737).
- **ts:** Save the same bytes as the Zig Core after a restore. A reissued call records its reissue's Clock reading and Charge, and a Run that waited on a restored call keeps that call's id as its last wait (#1746, #1781).

### Performance

- **spec:** Shrink the shared save format before its first release: Grants share their declarations, concurrent Runs share the Script Variables they start from, names and other repeated texts are written once in a new `texts` section, and Operation modes and Mark outcomes are single bytes. A Function Value with code no longer repeats its home Script. Saves are now smaller than the old TS JSON saves, and restore is faster (#1758).
- **ts:** Make `core.stateFingerprint(save)` read the State Fingerprint from the save's header instead of hashing every section, as chapter 10 specifies: about 4.3 ms down to 13 µs for an 800 KB save.

## [0.3.0] - 2026-10-28

### Added

- **ts:** Add a `closeTimeoutMs` driver option so `drive.close()` resolves after a bound, reporting Host `run` Promises still pending to `onCloseTimeout`, and document that a suspending Operation's `run` must settle once `call.signal` aborts (#1553).
- **ts:** Add `script.handlers` to Scripts loaded through `createGroup`, and `handlersOf(script)` for any Script, to call Handlers with plain JS arguments and answers over either Core. `group.load<T>()` optionally types those calls.
- **ts:** The TS Core runs `set` through a property's value, such as `set the isLocked of the door of me to true`, with one Get and one Set that a Stop, cancel or rewind never lands between (#1626).
- **spec:** `set` writes a path below a Host Object property, so `set the isLocked of the door of me to true` reads `door`, changes one key and writes it back with one Set. A Stop, cancel or rewind never lands between the read and the write (#1626).
- **spec:** A Host Manifest may name an Owner Kind with `ownerKind`: the Object Kind of `me` for its kind of Script, which tooling reads and the Core never does. `ExportManifest` writes it last and refuses a kind that isn't in `objectKinds` (#1628).
- **spec:** Add `withPath`, `withoutPath` and `hasPath` to the `map` Library, which write, remove and test a value through a Value Path given as data, and `pointerPath` to the `json` Library, which converts JSON Pointer text to a Value Path (#1631).
- **spec:** Add `applyPatch(doc, patch)` to the `json` Library, which applies an RFC 6902 JSON Patch to a value and raises the new `can't patch` error when an operation fails (#1632).
- **ts:** Add `inlineGrants` to expose plain JS functions as immediate or suspending Operations, with plain-data conversion and cancellation signals, over the TS Core and Zig Host Adapter (#1562).
- **ts:** Accept safe-integer JS numbers in `toValue` with `{ numbers: 'integer' }`, including inside arrays, objects and Maps. The default still refuses JS numbers.
- **ts:** Add `createGroup({ name, core?, ...driverOptions })` for a driven Group with `close(reason?)` and `await using` disposal. The root export defaults to the process-wide TS Core; `/wasm` requires an explicit Core.
- **spec:** Run `the elements of o`, `repeat for each` over it, and `every element … whose` / `the first element … whose` on the TS and Zig Cores, through the new `list-elements` instruction (#1627).
- **spec:** Specify walking a Host Object's Object Collection: `the elements of o` gives its members as a list, so `repeat for each` and `every element … whose` work over a room's contents (#1627).

### Fixed

- **ts:** `openSqliteDatabase('')` and `openSqliteDatabase(':memory:')` now say to open a file in a temporary directory instead, and the README explains why an in-memory database isn't supported.
- **ts:** Keep the TS debugger from pausing inside a `set` through a property's value, so a Stop, cancel or Rewind made at a pause can't land between its Get and its Set, and defer a replay landing recorded inside one until the Set (#1642).
- **ts:** Require Node 24.10 or later for every `@northtalk/ts` entry point, including Core-only applications, and verify the packed package and server runtime kits at that minimum. Node 22 and Node versions below 24.10 are no longer supported. Bun and browser support are unchanged.
- **ts:** Passing plain JS where a Value is expected, as in `script.invoke('hit', 'bob')`, now gives an error that names the call, the argument's position and its JS type. It suggests `text()`, `num()` or `toValue()`, or `script.handlers.<name>(...)` for a named Handler. This works on both Cores and for `invoke`, `request`, `deliver`, `decide`, `broadcast`, `call` and `callPump`.

### Performance

- **ts:** Reduce Script and Library Load time by compacting precedence syntax, climbing operator precedence in one parser task, building the semantic tree in the checker's bounds walk, and avoiding repeated token copies and line searches while lexing.
- **ts:** Run TS Core iteration, key reads, appends, function calls and returns on the fast path, and step many instructions per Group callback, cutting `core/fib` and `core/calls` Run time by roughly 35–45% on Bun (#1585).
- **ts:** Reduce TS Core instruction overhead by reusing charging scratch space, popping operand stacks directly and privately owning immutable Value and Map data (#1580).
- **ts:** Defer arithmetic result text until it is read, count decimal digits without BigInt string conversion, and skip multiplying or dividing a checked value by exactly 1.
- **ts:** Cut TS Core Load time by about 15%, and LSP reanalysis by about 13%, by finding the checker's per-element records by source position, sharing unchanged control-flow contexts, building tokens without object spreads and caching recent code identities (#1586).
- **ts:** Build map literals in one pass and append single List items along one edge path in the TS Core, so collecting record rows runs about a third faster (#1583).
- **ts:** Cache Text measurements and Characters in the TS Core, and normalize concatenation only at the join, so building and reading text avoids repeated full-string scans.

## [0.2.0] - 2026-10-23

### Breaking

- **spec:** The binary Request/Pump map layout, `request-pump-map-v1`, is retired. The Spec defines only the JSON and fields layouts. The Zig guest refuses the feature in `hello` like any unknown feature, and the experimental Go adapter no longer accepts `TALK_ZIG_REQUEST_PUMP=map` (#1334).
- **ts:** Add external-source Group snapshots with verified Host-supplied Script and extension sources, explicit variables-only recovery, and checkpoint support. Reduce both save modes with shared Grant declarations and compact JSON graphs. Native TS saves now use format 10; format-9 and older saves are no longer readable.
- **ts:** `@northtalk/ts` and `@northtalk/ts/wasm` export one `Core`, `Group` and `Script` interface, which the TS Core and the Zig Host Adapter both implement, so Host code typed against them switches Cores by its import (ADR 0121). The TS Core's classes are now `TsGroup` and `TsScript`: `Group` is a type only, and the `ScriptHandle` alias is gone. The Abstract Machine's `Script` export is now `CompiledScript`. `newDrivenGroup` takes the Core first, as `newDrivenGroup(core, options)`, and the driver works on either Core, with `close()` waiting for the adapter's Host Promises too. The adapter gains `Script.invoke`, `core.versions` on the TS Core matches it, and it now exports `toValue`, `fromValue`, `talk`, `nowMicros` and `SendFailedReason`.
- **ts:** Type Capability Host functions from their Shapes (ADR 0120): `do`, `run`, `start` and `fire` take arguments as JS values (`shape.text` as a `string`, `shape.number` as a `Decimal`, and so on), and may return the result's JS form. A Capability with a binding is now defined with `defineCapability<Binding>()(name, ops)`.

### Added

- **spec:** An `ask` may name a Result Target, `ask g to op x into y`, which puts the result into `y` as well as `it` (ADR 0112, #1340).
- **ts:** The TS Core parses and lowers a Result Target on `ask`: `ask world to lies item into location` puts the answer into `location` as `put it into location` would, and `it` is still set. A Join Member with a Result Target is `not in a join` at its `into` (#1340).
- **ts:** Add `newDrivenGroup` to `@northtalk/ts/driver` to create a Group already wired to its event-loop driver, so Requests can be awaited immediately (#1417).
- **ts:** Add `drive.close(reason)` and async disposal to stop a driven Group's Scripts, await Promise-backed Host operation cleanup, and cancel scheduling before releasing application resources (#1418).
- **ts:** Add `toValue` and `fromValue`, which convert between Script Values and plain JS data. `toValue` refuses a JS `number` unless the Host passes `{ numbers: 'decimal' }` (ADR 0119, #1419).
- **ts:** Add `Script.invoke(name, ...args)`, which resolves with a Request's answer, `nowMicros()` for manual Pumps, and a `talk` tag that dedents inline NorthTalk source and rejects JS interpolation (#1422).
- **spec:** Specify the TS embedding's `Script.invoke`, `nowMicros()` and `talk` source tag, renaming the unreleased `Script.call` so `call` keeps meaning a Function Value call (#1423).
- **spec:** Add the `degrees(x)` and `radians(x)` Built-ins, which convert between radians, Talk's one angle unit, and degrees. Each is correctly rounded to 34 digits like the trigonometric functions, so `radians(180)` is `pi` and `degrees(pi)` is `180` (#1450).
- **spec:** Add `http`, an optional Standard Capability with which a Script serves HTTP requests itself (`serve`, `unserve`, `respond`), the Script Runner that `northtalk app.talk` becomes, and a `Call`'s delivery id (ADR 0124, ADR 0125, ADR 0126).
- **ts:** Add `@northtalk/ts/http`, a server-only HTTP router on `node:http` that serves the `http` Standard Capability under Bun and Node: shared listeners, longest-prefix matching, Deliveries per request, answers settled from the Pump's reports, a 1 MiB default body limit answered 413, and graceful drain, with the language-neutral http test kit (ADR 0124).
- **spec:** Let a one-line `wait for` take a Guard after any timeout, as in `wait for pressed key or 30 s where key = "Y"`, in every Core (ADR 0109, #1247).
- **spec:** Specify Result Targets on tell-block Operation lines, Command Calls, call statements and waiting sends, including per-member assignment when a Join succeeds (#1350).
- **ts:** Add combined Request/Pump and Function-call/Pump outcomes on the TS and WASM Cores, retaining requested handles when Pump fails. Negotiate the selected binary Message Layer envelope and publish browser-safe, transferable Value/frame codecs under `@northtalk/ts/message-layer` (ADR 0110, #1256).
- **ts:** Give a `send failed` `ScriptError` a typed `reason`, such as `cancelled` or `errored`, so a Host can switch on it without decoding `data` (#1421).
- **ts:** Exchange WASM Operation, property, effect and Grant release callbacks in the negotiated binary fields envelope. Keep JSON compatibility with `createCore({ binaryCallbacks: false })` (#1314).

### Fixed

- **ts:** Support settle-pump frames in the transferable binary codec, preserving queued answers, failure Data and optional late Fuel (#1335).
- **ts:** Fault a talk.ts Run preempted in a Join at a member's saved call site when its reissued call has its Charge refused, recording the fault as a resumed Stretch (#1413).
- **ts:** Omit capability and operation fields from restored `call lost` errors, preserving source locations and Join member indexes (#1407).

### Performance

- **ts:** Run simple TS Core instructions through a fast path, with small integers kept as JS numbers, so `core/loop` runs about 7× faster with unchanged Fuel and allocation (#1297).
- **ts:** Speed up List item replacement in the TS Core without changing Fuel or logical allocation (#1293).
- **ts:** Reduce messaging and Script lifecycle overhead in the TS Core by skipping Trace formatting and Trace-only state counting when no Trace callback is installed, with unchanged Fuel (#1292).
- **ts:** Speed up Text Pattern searches by reusing matcher scratch storage, reducing thread allocation and freezing Match map pairs only once (#1294).
- **ts:** Decode each binary WASM callback Value once, and encode callback results directly from the answer, so binary callbacks are faster than JSON callbacks under both Bun and Node (#1318).

## [0.1.0] - 2026-10-17

### Added

- First public npm release of [`@northtalk/ts`](https://www.npmjs.com/package/@northtalk/ts/v/0.1.0), published under the MIT Licence from [`ts-v0.1.0`](https://github.com/odogono/odgn-talk/tree/ts-v0.1.0), for [#1173](https://github.com/odogono/odgn-talk/issues/1173).
- ESM and TypeScript declarations for the TS Core, Session Host, Stores, notifications, SQLite, driver, Zig reactor embedding and tooling surfaces. The package excludes the corpus replay helpers and `talk.wasm`.
- Support for Node 22 or later (`sqlite` needs Node 22.13 or later), Bun, evergreen browsers and TypeScript 5.9 or later, checked against the packed tarball.

Earlier development notes are preserved below in [Earlier unreleased history](#earlier-unreleased-history).

## Earlier unreleased history

### Changed

- The TS Core moved to `impl/ts/`, inside a Bun workspace whose root also holds the Spec tools in `tools/` ([ADR 0046](../../docs/adr/0046-each-core-lives-under-impl-beside-a-shared-spec.md)). Its corpus runner and browser smoke test are now `impl/ts/tools/`. The package and its exports are unchanged.

### Added

- The Session Host of chapter 12 in `@odgn/northtalk/session`, and the `northtalk` REPL in `tooling/cli`, for [#131](https://github.com/odogono/odgn-talk/issues/131). Entries, Session Commands, mocks, the virtual Clock, saves, user Libraries, export and the built-in `clock`, `calendar` and `locale` run as the Spec says, with each built-in answer recorded as a `~` line. The Session Host records the session through its environment's `record`, and `replayTranscript` replays one, comparing what it records. `corpus:run` runs the Session Transcripts in `corpus/sessions/`, and replays each one's `case.trace` as a Trace Case in both replays.

- Process-wide `createCore()`/`Core` and deterministic `exportManifest`, completing [#200](https://github.com/odogono/odgn-talk/issues/200). Existing free-function helpers share the Core's compile caches and definitions. Scripts reuse compilation across Groups, reloads and restores while retaining separate state and per-load checks; extension caching covers complete Script history. Host Manifests export sorted declarations and Shapes without bindings or executable Host callbacks.

- Host-side `decodeJson`, `encodeJson`, `coreVersions` and `Versions`, completing [#199](https://github.com/odogono/odgn-talk/issues/199). Plain JSON preserves exact decimal digits and scale, NFC strings and member order, with shared Host/Library tests for values and errors. Version metadata reads the generated language, Cost Model and Unicode pins and the save-format constant used by save and restore.

- Regression tests that a Limit Fault is never caught (no `catch` or `finally` runs) and that a runaway Script's fault leaves the other Scripts in its Group, and its own rolled-back state, intact, completing [#129](https://github.com/odogono/odgn-talk/issues/129)'s acceptance.

- `call failed` Host reports and `PumpResult.nextDeadline`, part of [#196](https://github.com/odogono/odgn-talk/issues/196). A `host error` now reports its call id, `{capability, operation}` and the Host-side detail (a thrown error, a result that breaks its Shape, or a refused failure code or key) beside its `call-failed` Trace record; the Script still sees no detail. `nextDeadline` is the `pumped` record's `next`. Five tests cover immediate and suspending calls, declared failures and deadlines.

- Group-level regression tests for the `initialiser failed` load diagnostic and the `duplicate object id` Host error, from the [#126](https://github.com/odogono/odgn-talk/issues/126) embedding API and diagnostic audit. The audit's remaining interface gaps are #196 to #200, recorded in the implementation guide.

- TS Core `Script.counters()` and public `Counters`, continuing [#126](https://github.com/odogono/odgn-talk/issues/126). Seventeen tests and three Trace Cases cover live, parked, completed and discarded work, faults, cleanup, event tests, Reissue, code changes and restore. Chapter 9 settles counting rules and chapter 11 adds `counters` input/output records.

- Queued Host Object messages follow the live Message Path at dispatch, continuing [#126](https://github.com/odogono/odgn-talk/issues/126). Twenty-four regression tests and three Trace Cases cover mailbox transfers, ordering, Requests and Script sends, Decisions, cancellation, receiver limits, path continuation, disposal and save/restore. `wait for … from` now supports evaluated object filters as well as named senders, including block waits and retained state accounting.

- TS Core Function Value calls across Scripts and from the Host through `group.call`, continuing [#126](https://github.com/odogono/odgn-talk/issues/126). Forty-one tests and four Trace Cases cover mailbox Runs, replies, defaults, captures, Home Script Grants and limits, cancellation, timeouts, stale handles and save/restore. Library Constant callbacks bind to the importing Script; display-form readers and corpus replay resolve earlier Host-held handles. The Spec settles foreign charging, Host arity failures, callback Constants/defaults and Function call inspection/error labels.

- TS Core fractional-exponent `^`, continuing [#126](https://github.com/odogono/odgn-talk/issues/126). It uses the correctly rounded `power` math while preserving the operator's Fuel, allocation, overflow fields and integer/Quantity rules. Regression tests and two Trace Cases cover results, domain errors, underflow, limits and rollback; the Spec clarifies operator diagnostics and charging.

- The final five seed Trace Cases are blessed by the TS Core and join the default CI replay: Fuel/allocation minimums, the Persistent State minimum, matching Fuel exhaustion, leading-group canonical patterns and empty-match replacement. Their headers derive the corrected figures and position from the Spec. All existing corpus cases now execute; the implementation guide records the remaining Core gaps for [#126](https://github.com/odogono/odgn-talk/issues/126).

- TS Core Locale Standard Capability factory and `LocaleImpl`, completing all five Standard Capability factories for [#126](https://github.com/odogono/odgn-talk/issues/126). Thirteen tests and three Trace Cases cover eight Operations, tag syntax, option defaults, dense ranks, result validation, Fuel, Library needs and save/restore replay. The Spec settles optional arguments, validation order and the syntax-only RFC 5646 contract.

- TS Core Calendar Standard Capability factory and `CalendarImpl`, continuing [#126](https://github.com/odogono/odgn-talk/issues/126). Ten tests and three Trace Cases cover six Operations, optional zones and disambiguation, domain and result checks, declared catalogue failures, Fuel rollback, Library needs and save/restore replay. The Spec settles Nothing defaults and invalid three-argument disambiguation.

- TS Core trailing Optional Capability arguments, continuing [#126](https://github.com/odogono/odgn-talk/issues/126). Twelve regression tests and three Trace Cases cover all Operation modes, Joins, literal and dynamic checks, Library compilation and imports, code changes, costs and save/restore settlement. The Host and Trace retain the supplied argument list.

- TS Core Console Standard Capability factory, `ConsoleImpl` and `shape.value`, continuing [#126](https://github.com/odogono/odgn-talk/issues/126). Ten regression tests and three Console Trace Cases cover `say`, nested Function Values, Library needs, reads with extra Fuel, cancellation, the human-input timeout, Host failures and save/restore replay. The corpus runner supports Console through `[[standard]]`.

- TS Core Clock and Timer Standard Capability factories, continuing [#126](https://github.com/odogono/odgn-talk/issues/126). Nine regression tests and three Trace Cases cover exact Pump readings, fixed declarations, Host timer calls, costs, Library needs and save/restore replay. The corpus runner supports `[[standard]]` for both.

- TS Core `GrantsAsUsed`, kept-Grant inspection and queued revocation, continuing [#126](https://github.com/odogono/odgn-talk/issues/126). Fourteen regression tests and three Capability Trace Cases cover caller aliases, Library needs, pending calls, code changes and save/restore replay.

- Library `needs` in the TS Core: explicit compilation declarations, direct and transitive Operation discovery, `missing grant` and imported-call mode/count/Shape checks, with caller bindings and suspension. Replacement retains dependent compilation declarations. Twelve regression tests and two Library Trace Cases continue [#126](https://github.com/odogono/odgn-talk/issues/126).

- TS Core same-family Save and Restore, Group Fingerprints, full and variables-only restores, Host rebinding and pending-call Answer, Fail, Reissue and Adopt, continuing [#126](https://github.com/odogono/odgn-talk/issues/126). Twenty-seven regression tests, nine blessed save/restore seeds and two new reissue Trace Cases cover the changes; every implemented Trace Case also runs with save/restore between eligible Pumps.

- TS Core Reload, Extend and atomic Library replacement with transitive importers, variable carry/reset, separate extension code units and stale Function Values, continuing [#126](https://github.com/odogono/odgn-talk/issues/126). Twenty-one tests, five `reload/` Trace Cases and the newly supported `pattern-size-literal-limit` seed cover the changes.
- Spec rules for the extension Persistent State cap, inherited tables and links in extension lowering, and preserving exact source scalars in Trace inputs.

- TS Core Broadcasts, AbortSignal cancellation for Requests and Decisions, CancelRun, sticky Stop Script and owner disposal, plus clause-level `queued`, `dropping` and `replacing` policies, continuing [#126](https://github.com/odogono/odgn-talk/issues/126).
- Cancellation cleanup with Segment rollback, call abandonment, a separate Cleanup Budget, Fuel Slices and cap preemption, and `cleanupFailed` reports; six cancellation Trace Cases and four newly supported seeds.
- Spec rules for post-Stop Deliveries and Group state, the cleanup-failure report shape, ready-state accounting and abandonment after preempted cleanup; replay handles Stops and CancelRun inside Host crossings and mailbox refusals ahead of queued inputs.

- Decisions in the TS Core: `decide`, `decideBroadcast`, `veto`, first-Segment Verdict sealing, `decided` reports, Message Path passing, Broadcast aggregation and `wait for` allowing a Decision, continuing [#126](https://github.com/odogono/odgn-talk/issues/126). Twenty-two tests and nine decision Trace Cases cover seals, preemptions, errors, faults, dispatch and recipients.
- Decision load checks for veto outside a deciding entry Handler, local Handler calls, veto in Joins and veto or deciding pass after a possible Suspension Point. Spec fixes include function-style Handler calls in the veto restriction, forbid veto inside a Join, define Broadcast overrides as additional per-recipient caps, and place dispatch-time `decided` records before the Handler's Stretch.

- Host Objects and the Message Path in the Core: `defineObjectKind`, `group.object`, `setParent`, `dispose`, owners and well-known objects, Deliveries and Requests to objects, climbing on `unhandled` and `pass`, `me` and `the target`, sends to objects and Command Calls up the path, properties with `prop` records, `isDisposed`, and objects in the display form and the Value Encoding; with `objects/` Trace Cases, and Spec fixes for `send … to me` in a Script that owns nothing, undefined properties and property failures, continuing [#126](https://github.com/odogono/odgn-talk/issues/126).

- Joins and `wait for` in the Core: Join Members started where they stand, `MaxJoin`, answers in start order, failing fast with `index` and abandoning the rest; one-line and block `wait for` with `from`, captures, Guards, timeouts and `after` branches, matched as each message is dispatched; and the `not in a join` and `empty join` load checks; with `suspension/joins` and `suspension/wait-for` cases, `max-join-minimum` blessed, and Spec fixes for an event's argument count, its test's charges and naming a Script in `from`, continuing [#126](https://github.com/odogono/odgn-talk/issues/126).

- Suspension in the Core: `wait`, suspending Operations with `answer`, `fail`, late costs and `maxPending`, `send … and wait` with its reply, `send failed` and `MaxWait`, and `and wait` calls to Handlers and local Function Values, with timers, `abandon` and `late-answer` records, Persistent State counting suspended Runs, and the `missing and wait`, `needless and wait` and `can't suspend here` load checks; with `suspension/` Trace Cases, six seed cases blessed, and Spec fixes for `wait`'s `wrong kind`, late-answer charges, `abandon`'s order and an unhandled Run's clause, continuing [#126](https://github.com/odogono/odgn-talk/issues/126).

- Capabilities and `send` in the Core: `defineCapability`, Shapes and Grants, the load checks of `ask`, `tell` and `say`, immediate and fire-and-forget Operations with their costs, `Charge`, Shape checks, `Fail` and `host error`, and `send` between Scripts with `mailbox full`; with `capabilities/` Trace Cases, the corpus runner's Stubs, the `mailbox-depth` seed case blessed, and Spec fixes for naming a Script in a `send`, Shape mismatch fields, `Fail` Data charges and `call` records, continuing [#126](https://github.com/odogono/odgn-talk/issues/126).

- The stdlib Libraries in the Core: `text`, `list`, `map`, `bytes`, `json`, `date` and `units`, compiled from their normative source and always available, with errors raised in stdlib code naming the Script's call (ADR 0037); with `stdlib/` Trace Cases, and Spec fixes for a stdlib Library's version and identity and for leaving them out of the Group Fingerprint, continuing [#126](https://github.com/odogono/odgn-talk/issues/126).

- Library calls in the Core: `compileLibrary`, `addLibrary` and the `add-library` Host Input, calls to imported functions and Handlers, imported Constants and defaults, Function Values made from Library code, errors and Limit Faults inside Library code, code identities that cover imports, and the `not in a library` load errors; with `libraries/` Trace Cases, and Spec fixes for adding a Library before its imports and for identities, continuing [#126](https://github.com/odogono/odgn-talk/issues/126).

- The number and Float Built-ins in the Core: `sqrt`, `exp`, `ln`, `log10`, `power`, `sin`, `cos`, `tan`, `asin`, `acos`, `atan` and `atan2`, correctly rounded to 34 digits, and `fromFloat64`, `fromFloat32`, `toFloat64` and `toFloat32`; with `math/` Trace Cases, and Spec fixes for the fields of their domain errors and the rounding of floats, continuing [#126](https://github.com/odogono/odgn-talk/issues/126).

- Instants and Civil Dates in the Core: the `instant` and `civilDate` Host constructors, their display form and `$instant` and `$date` Value Encoding, date arithmetic and comparison, `as civil date` and `as instant`, and the date Built-ins; with `dates/` Trace and Value Encoding cases, and Spec fixes for the fields of date errors, continuing [#126](https://github.com/odogono/odgn-talk/issues/126).

- Bytes and Binary Patterns in the Core: the `bytes` Host constructor, their display form and `$bytes` Value Encoding, `<< … >>` builds, Binary Pattern matching, `byte` chunks, `the bytes of`, `as text` and `as bytes`, comparison and Bytes searches; with `bytes/` Trace and Value Encoding cases, and Spec fixes for what chapters 4 and 8 left open, including the `bytes-sized` instruction for `v as n bytes` in a build, continuing [#126](https://github.com/odogono/odgn-talk/issues/126).

- Quantities in the Core: the `quantity` Host constructor, their display form, Value Encoding and ranges of them, Quantity literals, arithmetic and `as` through Base Units, equality and ordering in Base Units, and `abs`, `floor`, `ceiling`, `truncate` and `round` keeping the Unit; with `quantities/` Trace and Value Encoding cases, and Spec fixes for what chapter 3 left open, continuing [#126](https://github.com/odogono/odgn-talk/issues/126).

- The Core's Group: Load with code identities and load diagnostics, queued Deliveries and Requests, Pumps that follow chapter 5's turns with Fuel Slices, debt and the Fuel cap, Persistent State at each Segment's end, Inspect, and a Trace sink writing chapter 11's records; and Trace Case replay and bless in the corpus runner, continuing [#126](https://github.com/odogono/odgn-talk/issues/126).

- The Core's Abstract Machine: loading code units, Handler Clause dispatch, calls and Lambdas, unwinding through the Unwind Table, Cost Model 0 Fuel and allocation with Limit Faults and rollback, exact decimal arithmetic, chunks, properties, Built-ins, and Text Patterns on chapter 8's Pike VM, continuing [#126](https://github.com/odogono/odgn-talk/issues/126).

- Core normative lowering of checked Scripts and Libraries onto chapter 8's code units (constant pool, definitions, variables, objects, body table, code, Unwind Table and event table), with the canonical disassembly, generated instruction tables, a structural check of every lowered source against `machine.toml`, and explicit-stack passes for deep source, continuing [#126](https://github.com/odogono/odgn-talk/issues/126).
- Disassembly Cases under `corpus/disassembly/`, together emitting every instruction, and corpus runner support for running them and for `--bless`ing their expected files.

- Core construct and Guard diagnostics: duplicate map keys, number literal limits, unknown kinds and impossible conversions, misplaced `ignoring case` and `delimited by`, Text Pattern Captures in repetitions and invalid `as number`, misplaced rests, partial-byte bit runs, Script `private` declarations and Guard calls, Lambdas and Host Object properties, continuing [#126](https://github.com/odogono/odgn-talk/issues/126).
- Core control-flow and body-context diagnostics: misplaced `exit repeat`/`next repeat`, transfers that leave `finally`, `pass` and `the target` inside Lambdas, `pass` naming another message, and invalid Handler suffix combinations, continuing [#126](https://github.com/odogono/odgn-talk/issues/126).
- Core read-only Constant and Lambda capture checks, bare-variable `set` diagnostics, named function argument contracts, default ordering and initializer/default reference checks with exact diagnostic positions and ordering, continuing [#126](https://github.com/odogono/odgn-talk/issues/126).
- Core name resolution with typed semantic trees, source spans, whole-body local collection, Lambda captures, and exact ordered load-time diagnostics for invalid names, clashes and duplicate bindings, continuing [#126](https://github.com/odogono/odgn-talk/issues/126).
- A lossless Core modal lexer and predictive parser, with typed concrete syntax trees, original token/trivia spans, exact source reconstruction and first-error syntax diagnostics for [#126](https://github.com/odogono/odgn-talk/issues/126).
- Browser-safe generated syntax/Unit tables, regeneration checks and Core parsing tests covering diagnostic fixtures, corpus Scripts, Standard Libraries and documentation examples.

- The first TypeScript Core value foundation for [#126](https://github.com/odogono/odgn-talk/issues/126): generated, pinned Unicode 18 tables for NFC normalization, Character boundaries and case mapping.
- Immutable public text, number, boolean, Nothing, list and map values, with canonical display and Value Encoding readers and writers.
- Text helpers for NFC joins, scalar ordering, whole-Character literal searches and chunk splitting.
- Unicode conformance tests, value round-trip tests, an execution runner for the NFC encoding case, and a browser bundle with a smoke test.
- Type checks and implementation checks in CI, alongside the existing Spec checks.
- TypeScript linting with ESLint and `@nkzw/eslint-config`, formatting with Prettier, and CI checks for both.

### Changed

- TS Core step 1 ([#126](https://github.com/odogono/odgn-talk/issues/126)) is complete: the last five seed blessings and the four Value Encoding cases have had their human review. Stale "isn't blessed" and "Unblessed" headers in ten Text Pattern cases and the encoding cases are corrected, and the implementation guide and corpus README record the step's acceptance.

- Host reports and Inspection now match `talk.ts`, completing [#196](https://github.com/odogono/odgn-talk/issues/196). A `run end`'s `error` is a `ScriptError` (code, text message, other fields as `data`) rather than the raw map, and it carries `at` (code unit, Handler, instruction index and source position) for `errored` and `limit fault`; `limit` and `cleanupFailed` use the Trace's limit names. `unhandled` carries its `target` object. Suspended Runs in an Inspection give `wait`, `until` and `calls`, and mailbox entries omit absent `delivery`/`from` instead of `null`. `ScriptError.data` is now a `Value` (Nothing by default), so a rejected Request's `send failed` gives its reason as a map. Chapter 9 settles which instruction `at` names and what `until` covers. Twelve tests cover the reports and Inspection; Trace output is unchanged.

- `v as n bytes` in a build lowers to its value, its size and `bytes-sized`, so its size is kept.
- A Unit naming two Units of one Unit Kind, such as `2 m*ft`, is `bad unit` rather than a `LoweringError`.
- Twelve `limits/` and `text-patterns/` Trace Cases are blessed by the TS Core and run in CI ([#159](https://github.com/odogono/odgn-talk/pull/159)).
- The `text-model/` Trace Cases are blessed by the TS Core, with Cost Model 0's Fuel, allocation and Persistent State figures and their code identities, and run in CI ([#126](https://github.com/odogono/odgn-talk/issues/126)).
- Apply the shared lint rules and formatting to TypeScript implementation and Spec tooling.

### Fixed

- Wait-for event-test work now counts in a Pump's `fuelUsed`, the receiving Script's Fuel Slice and debt, and the Group Fuel cap ([#193](https://github.com/odogono/odgn-talk/issues/193)). Regression tests and three Trace Cases cover slice debt, the Group cap and faulting on resume.

- Corpus restore replay drops withheld Libraries from its current registry, so a later full restore uses the restored Group's Library set.

- Save format 2 preserves completed and discarded Run Fuel/allocation totals and Limit Fault counts, including variables-only restores. Format 1 is now `invalid save`, since its missing totals cannot be reconstructed without losing already spent work.

- The Spec settles moving-message admission and scheduling: transfers join the destination tail without a new depth check or dispatch charge; already started Runs stay put. Climbs continue from the last owner’s current parent, and receiver limits cannot be loosened by an earlier Host override. Script-addressed messages keep their original owner Target while climbing. Detaching an object writes the required `parent=nothing` Trace field.

- Function ownership is validated at inbound Host boundaries, including nested results, answers, failure Data and properties. Automatic Promise forwarding settles refused results as `host error`, including after Reissue. Foreign reply timers respect each Run’s MaxWait override. Corpus Stubs and answers resolve previously exported Function handles.

- The Spec now states that Run-ending `return`, `pass` and `veto` check Persistent State before their own charge, matching the Core and the corrected minimum-limit Trace. Suspension checks follow the charged instruction and any Host effect.

- Spec rules for Optional Capability argument omission: only an outer Optional suffix may be omitted, explicit Nothing remains supplied, and no placeholders or defaults are inserted. Declared costs still apply; `say` keeps exactly one source argument. No syntax or Cost Model rate changes.

- Spec gaps in Console's embedding interface and fixed declarations. The new `value` Shape accepts all values, including nested Function Values, so Console can show their text form; `any` remains data-only and storage still refuses Function Values. No syntax or Cost Model rate changes.

- Spec rules for Standard Capability factory costs: required per-Operation entries, bounded whole numbers, copied costs and ignored extra names; explicit Clock and Timer arities and error declarations; and Trace setup conflicts, Clock Stubs and Host-owned timer Deliveries. No syntax or Cost Model rate changes.

- Restoring retains each Grant's saved Operation set even when the Host rebinds a wider template, and preserves aliases such as `__proto__`. Existing extension calls reconstruct before revocation state applies. Reissue keeps revoked pending calls under Host control when their Grants rebind. Rejected Reloads and Library replacements keep old code, Grants and revocation state. The Spec fixes one-time Grant trimming, inspection, revocation no-ops and code-change boundaries; Cost Model rates are unchanged.

- Library Capability validation runs before code-cache reuse and on every Script import, including Reload, Extend, replacement and restore. Nested Lambda calls are checked once at their own sites. The Spec now fixes declaration input, needs ordering, alias names and import diagnostics; Cost Model rates are unchanged.

- Reissue Fuel cutoff preserves committed state and abandons only pending calls, including partially answered Joins. Backwards Pumps write their refusal while retaining queued inputs.
- Spec gaps in canonical Fingerprint declarations, Save id counters, numeric call-id ordering, reissue Fuel accounting and discarded Broadcast Decisions are settled. Cost Model rates are unchanged.

- Existing Script names no longer overwrite declared bindings during checking. Decision checks include calls from extensions into older vetoing Handlers, and Function Values receive immutable code identities before initialisers run.

- Persistent State counts ready Runs and their retained answers, as well as parked Runs and cancellation cleanup. Seven existing Trace Cases have corrected state figures; Cost Model rates are unchanged.

- Delivery and Decision limit overrides reject fractional, negative and non-finite values before allocating ids, including fractional `MaxWait`.

- Uncaught Run errors now enqueue the Script's `error` message, including `on error` text shorthand, `during` binding in Guards, dropping unmatched error messages and preventing an error-message chain. Pending waits observe these messages even without an error Handler; queued error messages count toward Persistent State until dispatch. Seven existing traces are re-blessed for that state and turn ordering.

- A Run's clause in its `seg` and `preempt` records is its entry Handler's, not that of a Handler it called by name.
- A Built-in that raises is charged by its own rate, `builtin.<name>`, as chapter 8 says, instead of failing on a rate that doesn't exist.
- The Core's parser, and the grammar check's, read a build whose first field is a build, `<< <<1, 2>> >>`, as chapter 1 lexes it.

[Unreleased]: https://github.com/odogono/odgn-talk/commits/main/
