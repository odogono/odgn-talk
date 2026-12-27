# Appendix A: Glossary

> **Note.** This appendix is informative, and generated from [`GLOSSARY.md`](../GLOSSARY.md), which is its source. Edit `GLOSSARY.md`, then run `bun run spec:gen`. The chapters hold the rules, and a term here only says what the chapters mean by it.

<!-- generated: glossary -->

## Embedding

**Host**:
The application that embeds the language, runs Scripts, grants Capabilities and sets resource limits. A Go server, a Bun server or a browser page.
_Avoid_: runtime, engine, platform

**Script**:
A unit of source code, written by an end user, that a Host loads and runs.
_Avoid_: program, plugin

**Library**:
A unit of source code, supplied by the Host, that holds Handlers, functions and Constants for Scripts to use. It has no state, no Grants and no mailbox of its own: its code runs inside the calling Script's Run, and a `wait for` in it observes that Script's messages.
_Avoid_: module, package, include

**Standard Library**:
The seven Libraries every Core ships with the language (`text`, `list`, `map`, `bytes`, `json`, `date`, `units`). Their names are reserved, and no two stdlib names are the same.
_Avoid_: stdlib module, prelude, runtime library

**Built-in**:
A function, property or Constant that is always available without an Import, because it can't be written in the language or a Guard must be able to use it. The Cores implement it natively.
_Avoid_: primitive, intrinsic, native function

**Example Host**:
A small Host kept alongside the spec to exercise the embedding API and the Conformance Corpus end to end. It is not a product.
_Avoid_: demo, sample app, example app

**Capability**:
A Host-granted permission to perform one kind of effect. Scripts have no ambient I/O; every effect goes through a Capability.
_Avoid_: permission, API access

**Standard Capability**:
A Capability whose Operation Declarations the spec fixes, so every Host offers the same shapes, while each Host supplies the answers: `clock`, `calendar`, `locale`, `timer`, `console`, `store`, `sqlite`, `user`, `http` and `peer`. `sqlite`, `user`, `http` and `peer` are optional: a Host may choose not to offer one, but a Host that offers it follows every rule the spec gives for it.
_Avoid_: built-in capability, system capability, core capability

**Store**:
A Host-kept collection of named values that outlives any one Script load, reached through the `store` Standard Capability. A Store is named by its Grant's binding, so Scripts granted the same name share it. It holds data values under text keys, never Function Values or Host Objects, and its changes commit or roll back with the Segment that made them.
_Avoid_: storage, database, cache, persistent state

**Locale**:
A BCP 47 tag naming the conventions of a language and region, e.g. `"de-CH"`, which the Host resolves to the nearest one it supports.
_Avoid_: language, culture

**Collation**:
A Locale's ordering of text, as opposed to the code-point order the language uses everywhere else.
_Avoid_: alphabetical order, sort order (unqualified)

**Operation**:
One named action a Capability offers, e.g. `fetch` on `http`, called as `ask http to fetch url and wait`, or `write` on `console`, called as `tell console to write "done"`. Each Operation is granted, costed and marked suspending or immediate on its own.
_Avoid_: method, command (unqualified), endpoint

**Reachable Operation**:
An Operation that a function or Handler may call, directly, through the functions and Handlers it calls by Name, or in a Function Value it makes. Tooling finds them from source, so the list may be marked incomplete. A message it sends starts another Run, whose Operations aren't included.
_Avoid_: effect, need (a Library's whole list), permission

**Capability Scope**:
A resource lifetime owned by one Run through a named Grant, opened and closed by declared Operations and abandoned by the Core if still open when its Run ends. It does not by itself make effects reversible.
_Avoid_: transaction (for all scopes), lexical scope, using block

**Segment-bound Operation**:
An Operation whose Host effects belong to the calling Segment and remain provisional until that Segment commits or rolls back.
_Avoid_: scoped Operation (for atomic effects), transactional Run

**Segment Coordinator**:
The Host object that begins, commits and rolls back the Segment-bound effects of every Grant whose binding the Host maps to it. All of a Segment's Segment-bound Operations must go through one Segment Coordinator, so that the Segment commits or rolls back as a whole.
_Avoid_: participant (for the Host object), transaction manager, resource manager

**Segment participant**:
The single Host-side party engaged in one Segment's Segment-bound effects. It is named by its first enrolled Grant and shared by every Grant on the same Segment Coordinator; it begins with the Segment's first Segment-bound Operation and ends when the Segment commits or rolls back.
_Avoid_: Segment Coordinator (for the per-Segment engagement), transaction

**Metered Operation**:
An Operation that obtains Fuel authorization incrementally before doing each chunk of work, with effects that are read-only or belong to the calling Segment.
_Avoid_: streaming Operation (for charging), billable Operation

**Operation Declaration**:
The data form of an Operation: its name, argument and result shapes, per-call cost, mode (immediate, suspending or fire-and-forget), Ask Word, longest time pending, and optional metering, Capability Scope and Segment-bound behavior. A Host may add a description and examples, which only tooling reads. The same form serves Hosts, the Conformance Corpus and tooling.
_Avoid_: signature, schema, spec (unqualified)

**Ask Word**:
The word after an `ask`'s receiver: `to` by default, or `for` when the Operation Declaration says so, for an Operation named for what it gives, e.g. `ask clock for now` against `ask http to fetch url and wait`. Each immediate or suspending Operation has exactly one, and a call that writes the other fails to load. A fire-and-forget Operation has none, since it is never asked.
_Avoid_: preposition, connective

**Value Encoding**:
The spec-defined, lossless JSON form of a value, with `$` tags for kinds that plain JSON can't hold (`{"$quantity": ["2.50", "GBP"]}`). The language-neutral message layer and Host storage use it. Scripts can't reach it, and the Conformance Corpus uses the display form instead.
_Avoid_: wire format, serialisation, tagged JSON

**Message Layer**:
The language-neutral form of the embedding interface: messages representing embedding calls, in JSON with values in the Value Encoding or, by opt-in, a binary form, for Hosts across an execution boundary. The Host starts every exchange, including those containing interim requests for Host work.
_Avoid_: protocol, wire format, RPC

**Instance Owner**:
The one party in a Host that holds a Core instance and conducts every Message Layer exchange with it, one complete exchange at a time, including the needs answered inside it. It may drive several Script Groups in that instance.
_Avoid_: conversation owner, driver, session (for the owner itself)

**Grant**:
A Capability made available to one Script at load, limited to a set of its Operations and carrying the Host's own binding data. The loader checks every Capability call against the Script's Grants.
_Avoid_: permission, token, entitlement

**Tell Block**:
A `tell g` … `end tell` block whose lines each call an Operation of the Grant `g`, as the one-line `tell` or `ask` that the Operation's declared mode allows.
_Avoid_: cascade, with block, receiver block

**Host Object**:
An opaque handle to something the Host owns, with identity: copying the handle never copies the thing. The only kind of value through which a Script can observe sharing.
_Avoid_: reference, native object, proxy

**Host Crossing**:
One synchronous call from a Run into its Host during a Pump: an Operation call or a Host Object property get or set. It writes one `call` or `prop` record, and it is where a pending Stop, cancellation, Rewind or refusal lands.
_Avoid_: callout, host call

**Crossing Pause**:
A Pump stopped at a Host Crossing until its Host answers, acknowledges a Grant release, or takes the crossing's Trace. Distinct from a paused Run.
_Avoid_: deferral, crossing (alone)

**Exchange**:
A **Host** call through the **Message Layer** that can pause during a **Pump**, Reload, Library replacement or **Causal Work cancellation**. It includes interim requests and replies, Grant releases and Trace records, and reserves its reference until the final reply. With `group-exchanges-v1`, an open Exchange blocks only its own **Script Group**.
_Avoid_: conversation, round trip, transaction

**Need**:
An interim Message Layer request for Host work, answered with the matching result under the initiating call's reserved ref before that call can finish. Needs include Operation, property and effect callbacks, Grant releases, crossing Trace delivery and restore binding resolution.
_Avoid_: callback request, reverse call

**Script Variable**:
A variable declared at Script level, visible to all of the Script's Handlers and kept for as long as the Host keeps the Script loaded.
_Avoid_: global, static, script property

**Core**:
An implementation of the language that Hosts embed: the TS Core or the Zig Core. Go Hosts run the Zig Core through the Go embedding ([ADR 0117](../docs/adr/0117-go-hosts-run-the-zig-core-and-the-go-core-is-retired.md)). None is the reference; each answers to the spec and the Conformance Corpus. Each is written from the spec, never translated from another Core.
_Avoid_: runtime, engine, interpreter (for the whole), VM, port (for a new Core)

**Host Adapter**:
A binding in one Host language that offers the embedding interface over a Core written in another, such as `@northtalk/ts/wasm` over the Zig Core, or the Go and Elixir embeddings. It adds no language behavior: the Core it wraps answers to the spec. A Core's own embedding, such as the TS Core's, isn't a Host Adapter.
_Avoid_: facade, wrapper, binding (for the whole), reactor (for the adapter rather than the guest)

**Payload**:
The bytes a Host ships to embed a Core: its code, bundled and minified, and for the Zig Core the reactor beside it. Quoted compressed unless stated.
_Avoid_: bundle size, footprint, binary size

**Script Group**:
A set of Scripts driven by one deterministic scheduler, so the order of messages between them is fixed by the spec. A message from outside the group is an input the Host delivers.
_Avoid_: realm, isolate, shard, cluster

**Group Fingerprint**:
A hash, defined by the spec, of everything that must match for two Script Groups to run in lockstep: the language and Cost Model versions, the code identity of each Script and Library, the Grants' Operation Declarations and the limits. It never covers state.
_Avoid_: checksum, version hash, handshake

**Pump**:
One Host call that runs a Script Group until nothing in it is runnable, its Fuel Slices are spent or its Fuel Cap is spent, leaving it Quiescent. A Group makes progress only inside a Pump.
_Avoid_: tick, step, run (a Run is something else)

**Delivery**:
One message the Host hands to a Script Group from outside, identified by a delivery id that the Run it starts reports.
_Avoid_: event (unqualified), request, dispatch

**Notification**:
A message about a change or occurrence in a Host-owned source, made available to interested Scripts through their Grants under the source-specific notification contract of [ADR 0061](../docs/adr/0061-host-notifications-share-routing-and-are-scoped-by-grant-bindings.md), specified in [Store watch Operations](07-libraries-and-the-standard-library.md#store-watch-operations). A Store change is one such Notification.
_Avoid_: event (unqualified), broadcast (for a source-specific notification)

**Subscription**:
A Script's ongoing interest in Notifications from a Host-owned source named by its Grant binding. Sharing a message name alone does not give a Script access to that source's Notifications.
_Avoid_: listener, callback, channel (for the interest itself)

**Serve Registration**:
A Script's named claim, made through an `http` Grant, on the HTTP requests whose path begins with a prefix. It is a kind of Subscription; of the registrations on one listener, the longest matching prefix wins.
_Avoid_: route, listener, mount

**HTTP Exchange**:
One HTTP request and its response, delivered to the Script whose Serve Registration matched it and answered only by the Run that Delivery started. In prose the inbound side is always an "HTTP request" in full, since a bare Request is the embedding call.
_Avoid_: request (alone), connection, context

**Peer**:
A Host Object that stands for one Peer Exposure of a Script in another Script Group, on this Host or another, got from a `peer` Grant or handed over in a Remote Send. Holding one is permission to send to it, and it travels only inside Remote Sends.
_Avoid_: node, remote, pid, proxy, Peer Language (that is a benchmark's comparison language)

**Exposed Script**:
A Script that has opted in, through its own `peer` Grant, to receiving Remote Sends: under a logical name by which Scripts in other Groups may reach it, or unnamed, through a Peer it hands out. A Script that isn't exposed can't receive a Remote Send.
_Avoid_: exported Script, published Script, served Script, Exposure (that is a Value Exposure)

**Peer Exposure**:
One way in to an Exposed Script: under a logical name, or unnamed and reached only through the Peers made for it. A Script has as many as it has names and unnamed `expose`s, and each lasts until it is withdrawn or its Lifetime ends, keeping its identity across a Restore.
_Avoid_: exposure (alone; that is a Value Exposure), endpoint, export, Peer Registration

**Peer Router**:
The Host component that holds a Host's Peer Exposures, routes Remote Sends to them and withdraws and restores them over their Lifetime. Moving the bytes is its links' job.
_Avoid_: peer table, exposure table, broker

**Remote Send**:
A `send` whose receiver is a Peer. It is delivered at most once, arrives at the Exposed Script as an ordinary Delivery, and with `and wait` gets the Run's return value as its reply.
_Avoid_: RPC, remote call, cross-node message

**Caller Identity**:
The data the receiving Host vouches for about who made a Remote Send, readable only by the Run that Remote Send started.
_Avoid_: sender, principal, user, caller (alone)

**Reconciliation Marker**:
A Notification that calls for refreshing a Subscription's whole watched subset from the source's current state when individual change details are unavailable, such as after notification overload or an offline restore.
_Avoid_: overflow event, dropped notification

**Decision**:
A Delivery by which the Host asks Scripts whether something may happen, such as a game move or a form submit, answered by a Verdict. Only a Handler Clause marked `, deciding` can `veto` it.
_Avoid_: decision-mode event, before-event, hook, query

**Verdict**:
The answer to a Decision: allowed, vetoed (with a reason from each veto) or undecided, when the deciding Run failed or was stopped before it answered. It is sealed at the end of the deciding Run's first Segment, so it never waits on a Suspension Point.
_Avoid_: result, response, outcome (a Run has an outcome)

**Root Delivery**:
The **Delivery** from which a **Run** or queued message descends, directly or through work spawned by other Runs. Each recipient of a **Broadcast** has its own Root Delivery.
_Avoid_: causal family, initiating Run

**Run Accounting**:
The reports a **Core** returns to the **Host** giving cumulative **Fuel** for each affected **Run**, followed by the **Causal Work** of each **Root Delivery** whose work changed. The Host builds each **Fuel Measurement** from them.
_Avoid_: Fuel Measurement (that is the Host's per-Entry total), metering, cost report

**Causal Work**:
The live **Runs** and queued messages of one **Root Delivery**, together with the count of its queued messages discarded so far. Its work is finished when no live Runs or queued messages remain.
_Avoid_: pending work, family, causal family

**Work Group**:
An experimental collection of **Root Deliveries** and **Broadcasts** whose lifetime the **Host** manages in one **Script Group**. Each **Root Delivery** belongs to at most one Work Group, and each **Broadcast** brings all its recipient roots into that same Work Group. It finishes once admission has closed and none of its Broadcasts remain undrained and none of its roots have live **Runs** or queued messages.
_Avoid_: operation (an **Operation** belongs to a **Capability**), **Script Group**, **Join**

**Causal Work cancellation**:
The **Host** ending the outstanding work of a **Root Delivery** across a **Script Group** without running Script cleanup. Cancelling a **Broadcast** covers all its recipients and their descendants.
_Avoid_: transaction rollback, lifecycle discard

## Conformance

**Spec**:
The chapters that state every rule of the language once, in its final form, together with their Data Files. Normative by default. It says what the language does, and the ADRs say why.
_Avoid_: standard, reference, docs, ADRs (as a source of rules)

**Data File**:
A machine-readable table in the Spec that both Cores must agree on, such as the error codes, the Unit Catalogue or the Cost Model. It is the truth, and the chapters only show it.
_Avoid_: spec table, config

**Conformance Corpus**:
The shared set of cases (Trace Cases, Disassembly Cases and Session Transcripts) that every Core must reproduce exactly. Together with the spec, it is the authority on what the language does.
_Avoid_: test suite, golden tests

**Trace**:
The spec-defined record of a Script Group's life: the Host Inputs it received, in order, and what it observably did in response (per Segment, its Fuel, allocation, Capability calls with their call ids, sends, outcome and fault step). Because it holds its own inputs, a Trace replays on its own.
_Avoid_: log, transcript, event log

**Host Input**:
One thing the Host does to a Script Group that the Trace records as input: a load, a Pump with its Clock reading, a Delivery, an answer, a cancellation, a save and so on.
_Avoid_: step, event, command

**Trace Case**:
A Conformance Corpus case made of a setup and one Trace. Replaying the Trace's Host Inputs on any Core must reproduce every other line of it exactly.
_Avoid_: test, fixture, golden file

**Disassembly Case**:
A Conformance Corpus case that pairs a Script with the exact Abstract Machine instructions it must compile to.
_Avoid_: bytecode test, snapshot test

**Stub**:
A result a Trace Case supplies in advance for the next call to an immediate Operation (or a charge for a fire-and-forget one), since such a call answers before any later Host Input could.
_Avoid_: mock (unqualified), fake, canned response

**Schedule Model**:
A small model of one scheduling rule, written from the spec and independent of every Core, whose every schedule is checked against each Core. When it and a Core disagree, the spec decides which is wrong.
_Avoid_: reference model, simulator

**Bless**:
To fill in a case's expected output from the Cores themselves, allowed only when every available Core produces the same output, and followed by human review.
_Avoid_: snapshot, record, accept

**Session Transcript**:
A recorded REPL session: its Entries and Session Commands in order, with the Clock readings, Capability answers and cancellations it saw. It is a Conformance Corpus case kind, kept in a readable form a user can share, and replaying it must give the same echoed output and Trace on every Core.
_Avoid_: history, log, recording, notebook

## Tooling

**Tooling**:
The programs that help authors write and debug Scripts (the LSP, the formatter, the Lint engine, the debugger and Folio), built on the TS Core. Nothing they produce is normative.
_Avoid_: SDK, devtools

**REPL**:
A command-line Host where a user enters source a line at a time and sees each result straight away, against a live session. Each Core has one.
_Avoid_: console, shell, interpreter

**Fix and Continue**:
In the debugger, editing a Script while one of its Runs is paused, then Rewinding that Run and Reloading the Script with its mailbox kept, so the same message runs again on the new code. The Script's other Runs are discarded, as a Reload discards them. A session makes it with `:fix`.
_Avoid_: hot reload, hot swap, live edit
_Avoid_: reset, reload, refresh

**Script Runner**:
The Host a `northtalk` command becomes when given a Script file: it loads the file as one Script, grants the Standard Capabilities it offers, Delivers `start` with the command's arguments, and lives while anything can still happen.
_Avoid_: interpreter, launcher, server

**Session Script**:
The one ordinary Script a REPL session builds up, to which every definition the user enters is added.
_Avoid_: session (as a language concept), workspace, scratch script

**Session Host**:
The part of a REPL that runs a session as an ordinary Host: it turns each Entry and Session Command into Host Inputs on the Session Script, and prints what comes back. Its behaviour is normative, since Session Transcripts replay through it.
_Avoid_: session (as a language concept), shell, kernel

**Session Setup**:
The declaration of a Session Host's Script Group: its Grants and their bindings, mocks, Host Objects, extension Capabilities and Libraries. The Session Host builds its live Group from it, and Trace replay builds a stubbed Group from the same value.
_Avoid_: session config, session state

**Session Driver**:
The Tooling that feeds a Session Host from a REPL: it collects multiline Entries, queues input while the session sleeps, wakes it at its deadlines, and turns an interrupt into `:cancel`. Not normative.
_Avoid_: REPL loop, settle loop

**Entry**:
One unit of input at a REPL prompt: one declaration, one statement or one expression. A statement or expression executes as a Run of an implicit Handler of the Session Script.
_Avoid_: line, cell, command, input

**Session Source**:
The Session Script's declarations, in the order they were entered, with each redefinition in its place. It is what an export of the session writes, and what every Reload of the Session Script loads, so a session means exactly what its export means as a file.
_Avoid_: history, buffer

**Foreground Run**:
The Run of the latest Entry, while the Session Host keeps the prompt for it: its console output is printed plainly, the user's typed lines answer its `read`, and an interrupt cancels it. Every other Run is in the background, and its output is printed with its run id.
_Avoid_: current run, active run

**Session Command**:
A `:`-prefixed instruction to the REPL or Folio's Message Box itself, such as `:limits` or `:inspect`, that is not part of the language and cannot be issued by a Script.
_Avoid_: meta-command, directive, magic command

**Declaration Documentation**:
The plain-text documentation attached to a named declaration, shared by session inspection, name discovery and editor hover. Each Handler Clause has its own documentation, and a Function Value keeps the documentation of its defining source.
_Avoid_: docstring, prose metadata

**Fuel Measurement**:
The Fuel spent by an Entry's Run and all Runs it transitively spawns, including detached work. It remains pending while any of those Runs or their queued messages remain, and excludes later Host Deliveries and pre-existing Runs awakened by the work.
_Avoid_: timing, elapsed time, Pump cost

**Value Exposure**:
One occasion on which a Core hands values to its Host, as a Session Transcript counts them: an Operation callback's arguments, a property setter's argument, a returned Script Snapshot, or any public report, whether or not it carries a value. Exposures are numbered in the order they happen, and a Function Value the Host receives is identified by its exposure and its place within it.
_Avoid_: crossing (that is a Host Crossing), callback

**Host Manifest**:
A data file a Host exports for one kind of Script, describing what that Script can use: its Grants and their Operation Declarations, the Libraries it may import, the messages it may receive, the Host Objects it may meet and any Owner Kind. Tooling reads it. The Core never does.
_Avoid_: type definitions, SDK, d.ts, host profile

**Lint**:
A piece of advice from tooling about a Script that loads. It never rejects code, and unlike a load-time diagnostic, parity doesn't cover it. Each Lint is a hint or a warning, the same for every user.
_Avoid_: warning (unqualified), diagnostic (unqualified)

**Source Form**:
The display form with the substitutions that make it valid source, which reads back as an equal value with the same display form: a Civil Date or Instant as an `as` conversion, and Text that isn't one quoted piece as one backtick literal. Tooling uses it to copy values into Scripts and tests, and nothing about it is normative. A value holding a Function Value or Host Object has none, so it is not readable.
_Avoid_: repr, readable form, literal form

**Test Script**:
A Script an author writes to test their own Scripts. It runs beside them in a fresh Script Group for each test, and reaches them only by message. Tooling runs it, and nothing it produces is normative.
_Avoid_: test suite, spec file, fixture

**Test Handler**:
A Handler of a Test Script that takes no parameters and is named `test` and then a capital, such as `testIncrements`. Each one is one test, which passes only when every Run it causes completes and every message it causes is handled.
_Avoid_: test case (the Corpus has cases), test method

**Property Test**:
A Test Handler that draws values, and so is run for several Trials. It passes only when every Trial passes.
_Avoid_: property (a Host Object has properties), generative test, fuzz test (the fuzzer compares Cores)

**Generator**:
A description of the values a Property Test may draw, such as whole numbers from 1 to 9 or a list of up to 20 prices. It is plain data, and holds no value until it is drawn from.
_Avoid_: arbitrary, strategy; the seeded source behind `random` is not a Generator

**Trial**:
One run of a Property Test with one set of drawn values, in a fresh Script Group.
_Avoid_: iteration, case, example, attempt

**Reduced Input**:
The simplest drawn values found that still give a Property Test's original failure.
_Avoid_: shrunk input, minimized input, counterexample

**Harness**:
The Capability only a Test Script is granted, through which it answers the calls the Scripts under test make, reads the calls they made, moves the Clock on, and draws values from Generators.
_Avoid_: mock framework, fixture, test double

**Folio Harness**:
The Harness given to a Test Script in a Folio Project, which can also press keys, click Elements, deliver `frame`, read Element properties and change Page.
_Avoid_: check Script, Play harness

**Recorded Test**:
A Test Handler Folio writes from a reader's keys and clicks in Browse and the time between them, ending in assertions about what the reader could see, which are taken from replaying that input.
_Avoid_: recording, play-through, golden file

**Test Library**:
The Library a Test Script imports its assertions and Generators from. It is supplied by the tooling that runs the test, and is not part of the Standard Library.
_Avoid_: assert library, test framework

**Documentation Example**:
A Session Transcript written in a Library export's Declaration Documentation, starting at a `>` line and ending at a blank documentation line. Each one replays in a fresh session as one test, and must reproduce its written output exactly.
_Avoid_: doctest, docstring example, example (alone)

**Benchmark**:
One named, measured workload, written once as a Script and run on each Core, and where it has a counterpart, in a Peer Language. It measures speed, not behaviour, and nothing it produces is normative.
_Avoid_: perf test, operation (that word means a Capability's action)

**Benchmark Suite**:
The whole set of Benchmarks, run together to find a Core's slow paths and to compare it with its Peer Languages.
_Avoid_: perf suite, test suite

**Peer Language**:
Another language a Benchmark is compared with: an embeddable scripting language such as Lua or Starlark, a relatable general-purpose one such as Python, a HyperTalk descendant such as AppleScript, or the Core's own host language as a ceiling.
_Avoid_: competitor, rival, baseline (unqualified)

## Browser authoring

Terms for [Folio](https://github.com/odogono/odgn-talk/issues/154).

**Folio**:
The browser application for authoring and playing Projects.
_Avoid_: creative tool, Studio, editor (for the application)

**Project**:
An authored collection of Pages, assets, Scripts and Libraries that forms one interactive creation.
_Avoid_: Stack, Book, application, folio (for the authored creation or its file)

**Code Browser**:
Folio’s view for selecting and editing the Scripts and Libraries belonging to a Project.
_Avoid_: Script windows, code workspace

**Example Project**:
A Project that ships with Folio and that an author can open and change as a copy, to learn how to build something.
_Avoid_: sample, demo, template

**Shared Link**:
A Folio URL that carries a whole Project without assets, and opens it as a copy. A Project with assets is shared as a `.folio` file instead.
_Avoid_: permalink, snapshot, save link

**Page**:
A scrolling visual surface within a Project, containing freely positioned Elements and optionally its own Owning Script.
_Avoid_: Card, screen, canvas (for the Page; a Canvas Element is an Element on it)

**Element**:
A visual item on a Page: rich text, an image, a button, a shape, a canvas or a Group Element, optionally with its own Owning Script.
_Avoid_: widget, component, control (for all Element kinds)

**Canvas Element**:
An Element whose contents are a Drawing made by Scripts or the Message Box.
_Avoid_: canvas (for the Page), sketch

**Drawing**:
The commands a Canvas Element has accumulated since its last `clear` or `background`, which keep only the current style, whether drawn during Play or from the Message Box. It is kept with the Project.
_Avoid_: picture, image, display list

**Drawing Reset**:
A `clear` or `background` that replaces a Drawing's commands with its current style, followed by the `background` itself.
_Avoid_: wipe, redraw

**Instrument**:
A named sound source a Folio Script plays notes and sounds on, such as a sampler of the Project's sounds, a sound chip or a synth.
_Avoid_: synth (for the general idea), voice, channel (both are parts of an Instrument)

**Instrument Parameter**:
A named setting of an Instrument, such as cutoff or attack, that Scripts `set` and the author edits. The value kept with the Project is where each Play Session starts, and a Script's `set` changes it only for that Play Session.
_Avoid_: knob, control (those are Elements), setting

**Transport**:
A Play Session's one musical timeline: its tempo, time signature and current bar and beat, which Scripts keeping musical time follow.
_Avoid_: clock (the Play clock is separate), sequencer, metronome

**Sound Pattern**:
A repeating musical figure a Script plays on an Instrument, one cycle per bar of the Transport, owned by the Script that started it.
_Avoid_: pattern (unqualified), loop, sequence, riff

**Mini-Notation**:
The compact text form of a Sound Pattern, e.g. `"bd [hh hh] sd, - cp"`, in which spaces divide a cycle into steps, brackets subdivide a step and commas layer figures.
_Avoid_: pattern string, step string

**Chord**:
Notes of a Sound Pattern that one step plays together, written with commas inside that step's brackets, as `[c4,e4,g4]`. Figures separated by commas outside any brackets are layers, not a Chord.
_Avoid_: stack, layer (for notes of one step), polyphony

**Pattern Event**:
One sounding of a part of a Sound Pattern's Mini-Notation, at a time on the Transport and for a length.
_Avoid_: step (as a term), hit, note (unless it plays an Instrument note)

**Playing Highlight**:
The Code Browser lighting up the Mini-Notation text of each Pattern Event while it sounds, as the Play Session browses.
_Avoid_: playhead, cursor, flash

**Literal Editor**:
An alternative view of one kind of source literal in the Code Browser, provided by an Add-on and shown in its own window, that edits the literal only by rewriting its text.
_Avoid_: Palette (an authored panel), inline editor, widget

**Piano Roll**:
The Literal Editor for Mini-Notation, laying a Sound Pattern's cycles out left to right with a row per note pitch or sound name.
_Avoid_: step sequencer, grid editor, drum machine

**Base Project**:
A Project that ships with Folio and that a new Project starts as a copy of, bringing its sounds, Palettes and Add-ons, such as Blank or Music. The copy remembers which Base Project and version it came from but never depends on it, carrying every sound it plays.
_Avoid_: template, starter, kit (for the sounds a Base Project brings)

**Group Element**:
A named composite Element whose members are Elements on the same Page, including other Group Elements. Its members retain their Page-wide names.
_Avoid_: Script Group (for a visual composite), folder, component

**Palette**:
An authored panel of Elements, kept with the Project and authored like a Page, that is shown in its own floating window during Browse and Present, its Scripts running across Page changes until the Play Session stops.
_Avoid_: panel, custom window, widget, plugin

**Add-on**:
A separately loaded part of Folio that provides Element kinds, Instrument kinds or Literal Editors a Project can use, either built with Folio and referenced by version, or carried in the Project's `.folio` file and run only once trusted.
_Avoid_: extension (an Extend's source), plugin, module

**Script Recipe**:
A small editable NorthTalk source example for a common authoring task.
_Avoid_: visual action, macro, behavior block

**Play Session**:
One interaction with a Project from its authored starting state until the reader or author stops playing.
_Avoid_: Run, Session Script, preview (for the session)

**Play State**:
The temporary state of a Play Session, including reader input, visual changes, created or deleted Elements and Script Variables, excluding a Canvas Element's Drawing, which is kept on return to Edit.
_Avoid_: Project, Script Snapshot, saved progress

**Browse**:
What Play does: run a Play Session in place, on the Page being edited, with the authoring windows and Palettes still open, including while live-coding. Returning to Edit discards its Play State.
_Avoid_: preview, test mode, Play mode, Perform

**Pause**:
To freeze a Play Session in Browse or Present: its time stops and reader input is ignored. While browsing, it can still be inspected and changed from the Message Box.
_Avoid_: break, suspend, halt

**Step**:
To advance a paused Play Session by one frame, then pause it again.
_Avoid_: tick, Pump, Segment

**Breakpoint**:
A line an author marks in Folio's Code Browser. While browsing, a Run that reaches it Pauses the Play Session partway through that Run. Breakpoints belong to the author's workspace, not the Project, and are ignored in Present.
_Avoid_: stop point, trap

**Statement Step**:
To move a Run stopped at a Breakpoint on by one statement: Step In follows a call or `send … and wait` into its callee, Step Over runs it to completion, and Step Out runs until the current frame returns. Always named with its qualifier; a bare Step is the frame Step.
_Avoid_: Step (alone), single-step, next

**Stopped Run**:
A Run held partway through at a Breakpoint, after a Statement Step or at a Recovery Pause while its Play Session is Paused; Watches and the Message Box evaluate in one of its frames, and a Resume or Statement Step continues it. At a Recovery Pause only a Debugger Choice continues it, and a Resume or Statement Step declines.
_Avoid_: halted Run, broken Run, stopped session

**Punch In**:
To load an edited Script into a running Play Session, keeping its Script Variables, at the next bar if the Script keeps musical time; its Sound Patterns are replaced by those its new code starts. Unlike Fix and Continue, no paused Run is rewound.
_Avoid_: hot reload, hot swap, live edit, live update

**Message Box**:
A window in Folio where an author types one line of NorthTalk and runs it at once. While browsing it acts on the Play Session; in Edit it changes the Project as one undoable edit.
_Avoid_: console, REPL, Message (for the window)

**Variables window**:
A window in Folio that, while browsing, shows the Script Variables of the Project's Script, the showing Page's Script and the Scripts of that Page's Elements with their current values, and, while a Run is stopped, that Run's frames and their locals, with the Recovery Offers a Debugger Choice can take at a Recovery Pause. After the Play Session ends it keeps the last values it showed until the next session starts.
_Avoid_: inspector, debugger window, watch window

**Watch**:
An expression an author adds to the Variables window, evaluated in a chosen context each time a paused Play Session changes, with its latest value shown.
_Avoid_: watch expression, inspector, probe

**Performance window**:
A window in Folio for inspecting a Play Session's Script workload and frame-message delivery, available in Browse and Present. It keeps the captured results after the session ends.
_Avoid_: FPS counter, Errors window

**Present**:
To run a Play Session full-window, with the authoring windows hidden except for explicitly opened performance diagnostics, as a reader would see it. Chosen explicitly from the Project menu, never by Play.
_Avoid_: publish, preview, fullscreen

## Syntax

**Reserved Word**:
One of the small, fixed set of structure words (`on`, `end`, `if`, `put`, `into`, …) that can never be a name. Every other word the language uses has its meaning only where the grammar gives it one, and can be a name elsewhere.
_Avoid_: keyword (unqualified), reserved keyword

**Command Call**:
A statement that starts with a word that isn't a Reserved Word, calling the Handler of that name with the rest of the line as arguments, e.g. `greet "Ann"`. With Argument Labels, the call names the Handler's Selector, e.g. `move knight to "e4"` calls `move:to:`.
_Avoid_: procedure call, invocation, message send (a `send` is something else)

**Host Command**:
A Command Call spelling of a granted Operation, written without `ask` or `tell`, e.g. `hide welcomeText` for `tell folio to hide welcomeText`. It is open to any Script holding a Grant that includes the Operation, and a Handler the Script defines with the same Selector takes precedence over it. An Operation that declares Argument Labels has a second, labelled spelling with its own Selector, e.g. `move a to b`. It never climbs the Message Path.
_Avoid_: built-in command, host function, prelude command

**Import**:
A `use … from …` line naming the definitions a Script or Library takes from a Library, e.g. `use pad, trim from text`. Only the names it lists are brought in.
_Avoid_: include, require

**Lambda**:
A `given` expression that makes a Function Value, e.g. `given r: the wind of r > 10`, or a `given r … end` block whose ending may also be written `end given`.
_Avoid_: anonymous function, block, arrow function, closure

**Parameter Shape**:
The `is a S` after a `function` parameter, as in `function sum xs is a list`. Unlike a Clause Shape, a mismatch raises an error on entry rather than trying another clause.
_Avoid_: type annotation, parameter type, Clause Shape (that is a Handler Clause's Guard-like test)

**Match**:
The plain map one Text Pattern match gives: `{text, range, captures, ranges}`, where `captures` and `ranges` are keyed by Capture name. The Match Search gives a list of them.
_Avoid_: match object, match data, result (unqualified)

**Match Search**:
An `every match of <p> in s` expression, giving the list of every match of a Text Pattern in a text.
_Avoid_: find all, global match, comprehension

**Counting Clause**:
The `counting i` that may follow a `repeat` head (before any **Collecting Clause**), initializing `i` to `0` at loop entry and counting each pass from `1`.
_Avoid_: index clause, loop counter, numbering clause

**Collecting Clause**:
The `collecting e into v` that may end a `repeat` head, gathering one value from each finished pass into a new list in `v`, its target.
_Avoid_: accumulator, collect clause, comprehension

**Whose Clause**:
The `whose c` that may end an ordinal Chunk Expression or an Every Head, keeping only the chunks for which `c` is `true`, with `it` as the chunk being tested. `every item of xs whose it > 3` gives a list, and `the first item of xs whose it > 3` gives one chunk or Nothing.
_Avoid_: filter reference, comprehension, where clause

**Whose Key**:
The Name that starts a Whose Clause's condition, read as a key or property of `it`: `amount` in `every item of orders whose amount > 100 GBP`. Only the first token is one, and a local of the same name isn't read there.
_Avoid_: implicit key, bare key

**Every Head**:
The `every item of xs` or `every element of o` that starts a Whose Clause's list form. It is never written without `whose`.
_Avoid_: every reference, every chunk

## Handlers

**Handler**:
An `on <message> … end` block that runs when its message or event reaches the Script. Its ending may repeat the message name as `end <message>`.
_Avoid_: callback, listener, function

**Argument Label**:
A word in a Handler's head, and at its call sites, that names the parameter after it, e.g. `to` in `on move piece to square` and `move knight to "e4"`. An Operation may declare labels too, and a call to it may write them, e.g. `ask world to move "pass" to "red hangar"`; unlike a Handler's, they don't change the name being called.
_Avoid_: keyword (that means a Reserved Word or a contextual keyword), named argument, parameter name

**Selector**:
A message's name together with its Argument Labels, written `move:to:`. Two Handlers with different Selectors handle different messages, and a message with no labels keeps its plain name.
_Avoid_: signature, method name

**Handler Clause**:
One of several Handlers for the same message, chosen by Destructuring the message's arguments and checking optional Clause Shapes and an optional Guard, Elixir-style.
_Avoid_: overload

**Clause Shape**:
The `is a S` after a Handler Clause's parameter, as in `on handle inv is an Invoice`. The clause matches only when that argument fits the kind or named Shape, as if a Guard tested it.
_Avoid_: type annotation, parameter type, contract

**Fallback Handler**:
A Script's `on any message m … end any message` Handler, which takes a message after none of the Script's Handler Clauses for its Selector matches, before it climbs the Message Path. It never takes a Broadcast, a Decision or an `error` message.
_Avoid_: catch-all (that suggests catching errors), doesNotUnderstand, default handler, method_missing

**Queueing Policy**:
What a Handler Clause does with a message that arrives while an earlier Run of the clause is still suspended. With no suffix the new Run starts and they run concurrently. `, queued` runs them one at a time, `, dropping` ends the new Run as dropped, and `, replacing` cancels the earlier Run.
_Avoid_: concurrency mode, lock

**Parked Run**:
A Run of a `, queued` Handler Clause held at dispatch, before its clause body runs, until the earlier Run of the clause ends.
_Avoid_: queued Run, blocked, held

**Guard**:
The `where` condition on a Handler Clause or match branch. The clause is selected only when the condition holds. A Guard may call Built-ins, but never a Script or Library function or a Function Value.
_Avoid_: filter, predicate

**Run**:
One execution in a **Script**, starting with message dispatch or an independent call to a **Function Value** and possibly spanning several **Suspension Points**. A Script never executes two Runs at the same instant, but a new Run may start while another is suspended.
_Avoid_: activation, invocation, task, thread, process

**Live Run**:
A **Run** that has started and has neither ended nor been discarded. Between **Pumps**, a Live Run is ready, suspended, parked or preempted.
_Avoid_: Active Run, running Run

**Run origin**:
The message selector or function that starts a Run. Work performed by internal calls belongs to the same Run origin; a separately started Run has its own origin.
_Avoid_: Entry, Handler self-time

**Suspension Point**:
A place where a Run may pause and let other Runs of the same Script proceed: a `wait`, a call to a Suspending Capability, a call to a Handler that may reach one, a Function Value called with `and wait`, or the end of a Join. Each is marked by `wait` in the source, with a Join marked by its `wait for all`, `wait for first of` or `wait for each of` head. Code between two Suspension Points runs without interruption, and every Suspension Point is known when the Script loads.
_Avoid_: await, yield point

**Wait**:
What a Run suspended at a Suspension Point, or a started Join Member, is waiting for: an Operation's answer, a reply to `send … and wait`, a `wait for` or `wait from` event or a deadline. A Wait ends when it is answered, when it times out, or when it is abandoned because the Run no longer needs it. The Host may still answer an abandoned Operation, but that answer resumes nothing.
_Avoid_: pending, promise, future

**Join**:
A `wait for all … end`, `wait for first of … end` or `wait for each of … end` block whose ending may also be written `end wait`. It starts every Join Member it reaches without waiting, then suspends once, at its closing `end`. `wait for all` fails fast and puts all answers in `it` in start order; `wait for first of` takes the first successful answer, abandoning the rest, and raises the earliest-started failure only if every member fails; `wait for each of` waits for every member to settle and puts `{ok: true, value}` or `{ok: false, error}` entries in `it` in start order.
_Avoid_: parallel block, gather, fan-out, Promise.all, Promise.any, Promise.allSettled

**Join Member**:
An `ask … and wait` or `send … and wait` inside a Join. It is started where it stands and answered at the Join's closing `end`.
_Avoid_: branch, task, future

**Timeout Block**:
A `with timeout of d … end timeout` block. Entering it sets one deadline, `d` after the Clock reading of the Pump in which it is entered. Every Suspension Point written inside it waits at most until then, and one that runs out of time raises `timeout` with `deadline: true`.
_Avoid_: deadline scope, time limit block, timeout scope

**Suspending Capability**:
A Capability with an Operation that the Host declares may take time to answer, so calling that Operation is a Suspension Point. Every other Operation answers immediately.
_Avoid_: async function, blocking call

**Result Target**:
The `into name` on a result-producing call statement, Command Call, statement `ask`, `tell`-block Operation line or waiting `send`, naming where its answer is put. A Join Member's Result Target receives its answer when `wait for all` succeeds, the winning answer when that member wins `wait for first of`, or its outcome map when `wait for each of` settles; `it` holds the Join's result.
_Avoid_: result binding, into clause, out parameter

**Message Path**:
The chain a message follows when a Script has no matching Handler Clause for it, and no Fallback Handler takes it (or a Handler passes it on): from the target object up through the parents the Host declares. What happens at the end of the chain is Host-defined for each kind of message.
_Avoid_: bubbling, propagation, inheritance chain

**Owning Script**:
The one Script whose `me` is a given Host Object, and so the first to receive messages delivered to that object. An object has at most one.
_Avoid_: attached script, behaviour, object script

**Owner Kind**:
The Object Kind a Host Manifest declares for the `me` of its kind of Script. Tooling reads it to complete and check `me`. The Core never does, and a manifest without one leaves `me` unknown.
_Avoid_: owner, me type, owner type

**Target**:
The object a message was delivered to, written `the target`. It stays the same as the message climbs the Message Path.
_Avoid_: receiver, sender, source

**Target Hold**:
A temporary restriction the **Host** places on one **Host Object** in a **Script Group**. It prevents new **Segments** from starting for messages and **Runs** with that **Target**, including messages accepted during the hold.
_Avoid_: Script pause, object lock

**Target cancellation**:
The **Host** ending outstanding work for one **Target** without running Script cleanup. It ends any **Target Hold** and leaves the object available for future messages.
_Avoid_: disposal, Stop

**Retired Target**:
A disposed **Host Object** the **Host** has retired so that no later message reaches it. A **Script**'s send raises `object gone`, and a **Host**'s send is refused with `target retired`. Outside Guards, a surviving **Run** reads its Host properties as Nothing, still reads its Core-held `id`, and reads its Elements as an empty collection when its Object Kind has one. None of these reads calls the **Host**.
_Avoid_: tombstone, dead object

**Broadcast**:
A **Delivery** to every **Script** in a **Script Group** that wants the message when the **Broadcast** drains, through a **Handler** or a pending `wait for`. Each qualifying **Script** is a recipient once, and a Broadcast never climbs a **Message Path**.
_Avoid_: publish, fan-out, multicast

**Quiescent**:
The state of a Script in which no Run is mid-step: every Run is suspended, queued, or preempted at a Fuel Slice boundary.
_Avoid_: idle, paused, stable

**Batch Reload**:
An all-or-nothing replacement of existing **Scripts** in one **Script Group** that preserves every **Live Run** and keeps outstanding Requests connected to their original callers.
_Avoid_: Partial Restore, hot swap

**Reload Preflight**:
A read-only assessment of a proposed **Batch Reload** against a **Quiescent** **Script Group**. The Group remains free to continue while the **Host** reviews the result.
_Avoid_: dry run, reservation

**Reload Plan**:
The immutable proposal from a successful **Reload Preflight**, including the candidate sources, their resolved dependencies and the assumptions to recheck before replacement.
_Avoid_: reservation, snapshot

**Reload Attempt**:
One application of a **Reload Plan** to its original **Script Group**, identified by the **Host** before preparation. The identity belongs to that Group and survives the loss of a caller.
_Avoid_: transaction, plan

**Prepared Reload**:
A **Reload Attempt** revalidated against the current **Script Group** and held ready for the **Host** to publish or abort. The Group is reserved for that decision.
_Avoid_: preview, snapshot

**Script Snapshot**:
The complete state of one or more Quiescent Scripts, taken at one instant: their Script Variables, mailboxes, suspended and preempted Runs, pending Capability calls, resource counters and the last Clock reading, as plain data plus Host Object ids.
_Avoid_: checkpoint, image, dump

**Embedded-source Snapshot**:
A Script Snapshot that contains its Scripts' original and extension sources. Its Libraries and Host bindings still come from the Host on Restore.
_Avoid_: self-contained snapshot

**External-source Snapshot**:
A Script Snapshot that identifies its Scripts' original and extension code, whose sources the Host supplies on Restore. Full Restore requires the exact identified code.
_Avoid_: partial snapshot, delta save

**State Fingerprint**:
A hash of a Script Group's state: everything a Script Snapshot holds except the Trace save id counter, with code counted by identity and Host Objects by Object Kind, id, parent and disposal. Two Groups with the same State Fingerprint are in the same state, on whichever Core and however and whenever they were saved.
_Avoid_: snapshot hash, checksum, state hash

**Restore**:
Rebuilding a Script Group from a Script Snapshot, on any Core, whichever Core saved it. Its Host Objects come back as new handles, keeping their Object Kind, id, parent and disposal.
_Avoid_: load, deserialize, rehydrate

**Partial Restore**:
A Restore whose only mismatch is that some Scripts' code changed. It continues the Scripts whose code matches exactly, and rebuilds each changed Script from its new code as a Reload would leave it, with its Script Variables carried over, and its mailbox kept if the Host asks.
_Avoid_: selective restore, mixed restore

**Resolve**:
The Host's step in a Restore that turns each saved Host Object's Object Kind and id back into the thing the Host owns. One it can't resolve comes back disposed.
_Avoid_: rebind, name resolution (that's for names in Scripts)

**Segment**:
The part of a Run between two consecutive Suspension Points, or between one and the Run's start or end. A Segment is all-or-nothing: if it ends in a Limit Fault, its changes to Script Variables are undone.
_Avoid_: turn, slice, tick

**Stretch**:
One uninterrupted piece of a Segment, from the Run's start, a resume or its continuation after a preemption, to the Segment's end or the next preemption. A Segment that is never preempted is a single Stretch; one preempted by a Fuel Slice spans several.
_Avoid_: slice, burst, run (a Run is the whole handling of one message)

**Rewind**:
Ending a Run that hasn't yet passed a Suspension Point as if it had never started: its Segment is rolled back and its message goes back to the head of its Script's mailbox, to be dispatched again. Effects that a rollback can't undo stay done, and happen again on the redispatch.
_Avoid_: restart, retry, rerun, restart frame

## Resources

**Fuel**:
The deterministic, abstract measure of work a Run does, charged by the Cost Model. The same Script with the same inputs uses the same Fuel on every Host.
_Avoid_: gas, steps, CPU time

**Cost Model**:
The versioned, normative table of how much Fuel each operation costs and how large each kind of value counts as.
_Avoid_: pricing, cost estimate

**Abstract Machine**:
The normative stack machine that every Core's compiler targets: its instruction set, and the exact instructions each construct lowers to. Fuel is charged per instruction, code positions are instruction indices, and a Run can be preempted only between instructions. It is versioned together with the Cost Model.
_Avoid_: bytecode, VM, IR

**Unwind Table**:
The normative table, one per code unit, that says where an error goes: for each instruction range, a `catch`, `finally`, `guard` or `offer` entry and its target. Catch search tests before unwinding, and an offer entry names the active recovery actions. Entering a `try` costs nothing.
_Avoid_: exception table, handler table (a Handler is something else), landing pads

**Fuel Slice**:
A Host-set amount of Fuel after which a Run is preempted at the next instruction boundary, e.g. once per game tick. Fuel spent past the end of a slice is carried as debt into the next one.
_Avoid_: quantum, time slice (unqualified), tick budget

**Fuel Cap**:
A Host-set amount of Fuel that all of a Group's Scripts together may spend in one Pump. Once it is spent, the running Run is preempted and the Pump ends. Unlike a Fuel Slice, it bounds the whole Group, not each Script.
_Avoid_: Group slice, Pump budget

**Fuel Estimate**:
An advisory account of the Fuel a Handler or function would use, worked out from its lowering and the Cost Model without running it: fixed bounds, a cost per pass of each loop, and the terms that depend on values. A Run is always charged by the Cost Model, never by its estimate.
_Avoid_: cost estimate, static cost, gas estimate

**Fuel Bound**:
The most **Fuel** a Handler or function can use under stated caps on value sizes, members visited during each **Object Collection** enumeration and loop iterations, worked out from its **Fuel Estimate**. A **Run** that stays within the caps never uses more, even if enumeration fails partway through.
_Avoid_: total estimate, worst case (unqualified)

**Preemption**:
Stopping a Run at an instruction boundary once its Fuel Slice or the Group's Fuel Cap is spent, so other work can run. The Run later continues from the same point in the same Segment, starting a new Stretch.
_Avoid_: yield, interrupt

**Allocation Budget**:
The limit on how much value a single Run may construct, counted by logical size, with frees ignored.
_Avoid_: heap limit, memory limit (unqualified)

**Persistent State**:
Everything a Script retains between Segments: its Script Variables, the frames of its suspended Runs and the messages in its mailbox, counted by logical size and capped.
_Avoid_: heap, live memory

**Limit Fault**:
The end of a Run caused by exceeding a resource limit. A Script can never catch it; any executing Segment is rolled back and no further Script code runs in that Run.
_Avoid_: out-of-memory, resource error, exception

**Cleanup Budget**:
The **Host**-set **Fuel** allowance shared by a **Run**'s `finally` blocks during ordinary cancellation. Cleanup ends when it runs out. **Target cancellation** and **Causal Work cancellation** skip Script cleanup entirely.
_Avoid_: grace period, finaliser budget

**Clock**:
The Host-supplied source of time that the scheduler reads to fire waits and deadlines, passed as each Pump's one reading. The core has no clock of its own. A Script reads it only through the `clock` Standard Capability.
_Avoid_: timer, system time

## Errors

**Error**:
A plain map with a text `code`, raised by `throw`, by a built-in, by a Capability or by a failed `send … and wait`. It is caught by Destructuring in a `catch` clause; uncaught, it ends the Run as `errored`. Limit Faults and cancellation are not Errors.
_Avoid_: exception, fault (a Limit Fault is something else), failure (unqualified)

**Error Code**:
The lowercase text in words that names what went wrong, e.g. `"capability revoked"`. Codes the Core raises are listed, with their fields, in the error-code catalogue, and parity covers them exactly; the `message` wording is not covered.
_Avoid_: error type, error class, errno

**Recovery Offer**:
A named recovery block declared by active code with `offer`, which a caller may choose before failed frames are discarded. It preserves work in the owning frame and enters declared recovery code after exited cleanup; it never resumes an arbitrary failed expression.
_Avoid_: restart, Error Restart, retry, continuation, resumable exception

**Recovery Catch**:
A catch explicitly marked `before unwind` whose body runs while failed continuations remain retained, so it can choose an active Recovery Offer within the current Run. It cannot suspend, and falling through declines to the next catch. Every catch is tested before unwinding; only an ordinary catch that accepts unwinds.
_Avoid_: error backstop, ordinary catch, handler (unqualified)

**Recovery Pause**:
The debugger's stop of a Run at the decision that would end it `errored`, when catch search has accepted nothing but Recovery Offers remain eligible, before any exited `finally` runs. A nested failure that an outer catch may still accept never makes one. A Debugger Choice answers it.
_Avoid_: restart prompt, break on error (that pauses before any raised error unwinds)

**Debugger Choice**:
A person's answer to a Recovery Pause: choose one eligible Recovery Offer with arguments they give, as an outermost Recovery Catch would, or decline so the Run unwinds and ends `errored`. Only the debugger makes one; a Script sets recovery policy with a Recovery Catch.
_Avoid_: manual restart, interactive restart, injected choice

**Host Error**:
A Host's misuse of the embedding interface, refused at the Host call that made it with a code from the Host error catalogue, e.g. `clock backwards` or `reentrant call`. It never reaches a Script, unlike an Error or a Capability's `host error`.
_Avoid_: host exception, API error, `host error` (that's a Script-visible Error Code)

## Matching

**Text Pattern**:
A readable alternative to regular expressions for matching text, in the style of SenseTalk's Pattern Language, e.g. `<"ID-", num: 4 digits as number>`. It is also an immutable value kind, so Text Patterns can be stored, passed around and spliced into one another.
_Avoid_: pattern (unqualified), regex

**Capture**:
A named part of a Text Pattern, written `name: element`, whose matched text is bound to that name. A Capture that took no part in the match binds Nothing.
_Avoid_: group, capture group, submatch

**Typed Element**:
A Text Pattern element that both matches a literal of some kind and converts it to that kind, so the Capture holding it binds that kind rather than text. The only one is `a number`.
_Avoid_: typed capture, converter

**Destructuring**:
Matching the shape of a structured value (list, map) and binding its parts to names, e.g. `[first, ...rest]` or `{type: "invoice", amount: a}`.
_Avoid_: pattern (unqualified), unpacking

**Binary Pattern**:
Destructuring for Bytes, written `<< … >>`, that reads fixed-layout fields left to right and binds them, e.g. `<< len: uint16, body: len bytes, ...rest >>`. It never searches and never backtracks. The same brackets build Bytes, with `value as type` fields.
_Avoid_: bitstring, binary match, byte pattern, Text Pattern on bytes

## Values

**Value Semantics**:
The rule that no Script-created value (text, number, list, map) is ever both shared and changeable: changing a value through one name is never visible through another.
_Avoid_: immutability, copy-on-write (those are ways to implement it)

**Kind**:
The category every value belongs to, one of fourteen (`nothing`, `number`, `map`, `function`, `object`, …). It is what `is a` tests and `kindOf` gives. Not a Unit Kind or an Object Kind, which group Units and Host Objects.
_Avoid_: type

**Shape**:
A description of the values accepted at a boundary or by an explicit check, constraining their Kind, contents, Unit, Unit Kind, Object Kind or exact scalar value. A Shape describes acceptance, without transforming the value.
_Avoid_: schema (for a Shape), type (for a Shape)

**Named Shape**:
A Shape declared in a Script or Library with `shape Name is …`, in a readable spelling that lowers to Shape data. The name is a Constant holding that data, and `x is a Name` tests a value against it as `conforms` does.
_Avoid_: type alias, schema

**Literal Union**:
A **Shape** that offers a choice of scalar literals, possibly of different **Kinds**, and may also accept **Nothing**. For example, `optional ("ascending" or "descending")` and `"ascending" or "descending" or nothing` accept the same values.
_Avoid_: enum

**Tagged Union**:
A Shape whose every alternative is a map with the same required key, the **Tag Key**, holding a different literal in each, as in `{type: "invoice", amount: GBP} or {type: "refund", reason: text}`.
_Avoid_: discriminated union, sum type, enum

**Variant**:
One alternative of a Tagged Union, identified by its Tag. An alternative may be written in place or be another Named Shape.
_Avoid_: case, branch (that belongs to `match`), subtype

**Tag**:
The literal a Variant holds under the Tag Key, such as `"refund"`, which tells it from the union's other Variants.
_Avoid_: discriminator, type field

**Mapping**:
An ordered description of how selected input values are checked and transformed into a new map. Its rules combine Selection Paths, destination Value Paths and optional Shapes and transformation functions. The `map.transform` Library export executes a Mapping under [chapter 7](07-libraries-and-the-standard-library.md#checked-mappings), returning complete output or diagnostics; its callbacks use restricted execution.
_Avoid_: transforming Shape, changeset

**Function Value**:
A value that can be called: made by a Lambda or by naming a Script or Library function, and holding its Home Script, its code and the values it captured.
_Avoid_: closure, callback, function object, lambda (that's the literal)

**Home Script**:
The Script a Function Value was made in, and the only one it ever runs in: a call from anywhere else is a message to it.
_Avoid_: owner, origin, owning script (that's for Host Objects)

**Container**:
Somewhere a value can be put: a variable, or a chain of chunks and keys rooted in one, with no Built-in property along that path, optionally followed by `at` Path levels (`product at /reviews/2/rating`). Value mutation through a Container rebinds its root variable; a Host Object property target used by `set` instead identifies a property to change and may also be rooted in `me`, `it` or `the target`.
_Avoid_: slot, lvalue, reference

**Value Path**:
A list of keys and 1-based positions that locates a value inside nested maps and lists, e.g. `["orders", 1, "total"]`. It is the list form of a Path; `lookup`, `withPath`, `withoutPath` and `hasPath` follow one.
_Avoid_: key path, keypath, path (unqualified; that's the Path kind)

**Path**:
A value kind that locates a value inside nested maps and lists: a sequence of keys and 1-based positions, written as a Path Literal and shown in that form. It converts to and from a Value Path with `as list` and `as path`.
_Avoid_: JSON Pointer, pointer, key path

**Path Literal**:
The source form of a Path, `/`-separated segments such as `/reviews/2/reviewerName`, where a Word or quoted text is a key, an integer is a 1-based position, `${e}` supplies one whole segment and `${...e}` splices several. `/` alone is the empty Path.
_Avoid_: JSON Pointer, pointer expression, path expression

**Path Access**:
Reading or writing the value a Path locates inside another value, written `x at p`. A missing step reads as Nothing, and a write never makes a missing parent.
_Avoid_: pointer lookup, path lookup

**Path Pattern**:
A pattern that tests the value a Path locates inside the value being matched, e.g. `/customer/tier is "gold"`. A missing path fails the match; without `is` it tests only that the path exists.
_Avoid_: pointer pattern, path guard

**Selection Path**:
A sequence of map keys, list positions and optional wildcards that selects values from nested maps and lists. Each selected value has its own concrete Value Path.
_Avoid_: Value Path (when selecting multiple values), JSON Pointer

**Constant**:
A named value fixed when its Script or Library loads, declared with `constant`. It can never be put into. Built-in Constants such as `pi` and `newline` are fixed by the language version instead.
_Avoid_: static, final, script variable (a Script Variable can change)

**Chunk Expression**:
A readable reference to part of a value by kind and selector, e.g. `word 3 of line 2 of report`, or to a member of an Object Collection.
_Avoid_: substring, slice

**Object Element Reference**:
A Chunk Expression selecting one Host Object from an Object Collection by name or position, e.g. `element "door" of room`.
_Avoid_: property lookup, Message Path traversal

**Character**:
One user-perceived character of text: an extended grapheme cluster under the Unicode version the language version pins. Indexes, ranges, lengths and Text Pattern positions all count Characters.
_Avoid_: code point, rune, char, code unit

**Bytes**:
An immutable sequence of 8-bit values, the kind that Binary Patterns read and build. Its length and positions count bytes, never Characters. Bytes become text only through an explicit `as text`.
_Avoid_: binary, buffer, blob, byte array

**Unit**:
A unit of measure attached to a number (e.g. `5 kg`), taking part in conversion and arithmetic.
_Avoid_: dimension, suffix

**Quantity**:
A number together with its Unit, e.g. `5 kg`. The Unit is part of the value, so `5 kg` and `5` are different values.
_Avoid_: measurement, unit value, tagged number

**Object Kind**:
A family of Host Objects the Host defines once per process, with its properties and optional Object Collection, such as `door` or `item`. Every Host Object is made with one, and `objectKind` gives its name. Not a Kind: every Host Object's Kind is `object`.
_Avoid_: object type, class

**Object Collection**:
An ordered collection of Host Objects exposed by a Host Object, with a unique name for each member. Its membership and order are independent of Message Path ancestry. `the elements of o` gives its members as a list, as they were when it was read.
_Avoid_: child list, parent graph

**Unit Kind**:
The family of Units that convert into one another because they measure the same thing, e.g. mass (`kg`, `lb`) or volume (`L`, `m^3`). Exact and calendar durations are separate Kinds, and each currency is a Kind of its own.
_Avoid_: dimension, unit type

**Base Unit**:
The one Unit of each Unit Kind that the others are defined against, and that equality and conversion go through, e.g. `m`, `kg` or `s`.
_Avoid_: SI unit, canonical unit

**Compound Unit**:
A Unit built from other Units by multiplying, dividing and raising to a power, e.g. `mi/hr`, `m^2` or `kg*m/s^2`.
_Avoid_: derived unit, unit expression

**Calendar Unit**:
A Unit of duration (month, year) whose length depends on the date it is added to, so it never converts to exact time and is never part of a Compound Unit.
_Avoid_: nominal duration

**Musical Unit**:
A Unit (`bar`, `beat`) counted on a Host's Transport rather than given a length by the Unit Catalogue, so it never converts to exact time or to the other, and a wait in it ends on a bar or beat line.
_Avoid_: musical time unit, tempo unit, cycle

**Unit Catalogue**:
The fixed table of every Unit, with its Unit Kind and exact conversion factor to its Base Unit, that a language version pins. Neither Hosts nor Scripts can add to it.
_Avoid_: unit registry, unit table, units list

**Range**:
A value made with `..` from two numbers, or two Quantities of one dimension, e.g. `1..10` or `3 m/s..7 m/s`, that `is in` tests and `repeat for each` walks. Chunk indexes and a Match's position are ranges.
_Avoid_: interval, span, slice

**Nothing**:
The single value meaning "no value here", distinct from empty text, an empty list or an empty map.
_Avoid_: null, nil, undefined, empty

**Instant**:
A point on the global timeline, independent of any time zone.
_Avoid_: timestamp, date (unqualified)

**Civil Date**:
A calendar date with an optional time of day, and no time zone attached, e.g. `2026-09-27`. A date-only Civil Date is never equal to one with a time of day, and can't be ordered against it.
_Avoid_: local date, naive date, date (unqualified)

**Zone Rules**:
A plain value holding a named time zone's offsets from UTC over a window of Instants, copied from the Host's zone data, which lets a Script convert between Instants and Civil Dates in that zone without a Grant.
_Avoid_: zone value, timezone, tz, zone (unqualified)

## Text construction

**Raw Text Literal**:
Text enclosed by a matching fence of three or more double quotes, preserving its content without interpolation or escapes, subject to the language's margin and normalization rules.
_Avoid_: Line Text, heredoc

**Interpolated Text**:
Text written between backticks, with expression results inserted when it is evaluated.
_Avoid_: Line Text, template value

**Interpolation Hole**:
An expression inside `${…}` in Interpolated Text, whose text form is inserted at that position.
_Avoid_: placeholder (for an expression)

**Format Template**:
Ordinary text with `${…}` placeholders that a formatting function fills from supplied values or date fields. It contains no captured expressions.
_Avoid_: Interpolated Text, template value

<!-- end -->
