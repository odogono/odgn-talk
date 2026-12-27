# 5. Handlers, messages and scheduling

_Draws on:_ [ADR 0004](../docs/adr/0004-scripts-are-actors.md), [ADR 0006](../docs/adr/0006-limit-faults-roll-back-the-segment.md), [ADR 0009](../docs/adr/0009-twin-cores-held-to-bit-for-bit-parity.md), [ADR 0010](../docs/adr/0010-normative-lowering-onto-a-stack-abstract-machine.md), [ADR 0015](../docs/adr/0015-the-host-drives-the-core-through-a-pump.md), [ADR 0016](../docs/adr/0016-messages-reach-scripts-through-core-owned-object-parents.md), [ADR 0017](../docs/adr/0017-errors-are-plain-maps-raised-with-throw-and-caught-by-destructuring.md), [ADR 0020](../docs/adr/0020-scripts-share-code-through-stateless-libraries.md), [ADR 0021](../docs/adr/0021-the-stdlib-is-a-small-built-in-core-plus-libraries-written-in-the-language.md), [ADR 0025](../docs/adr/0025-lambdas-are-first-class-function-values-that-run-in-their-home-script.md), [ADR 0026](../docs/adr/0026-a-join-starts-several-calls-from-one-run-and-suspends-once.md), [ADR 0031](../docs/adr/0031-a-decisions-verdict-is-sealed-at-the-end-of-its-first-segment.md), [ADR 0042](../docs/adr/0042-block-ending-suffixes-are-optional-and-explicitness-is-lint-advice.md), [ADR 0055](../docs/adr/0055-handlers-name-their-parameters-with-argument-labels-that-join-the-selector.md), [ADR 0057](../docs/adr/0057-a-send-may-compute-its-message-name.md), [ADR 0064](../docs/adr/0064-a-fallback-handler-receives-messages-no-clause-matches.md), [ADR 0073](../docs/adr/0073-a-timeout-block-sets-one-deadline-for-the-waits-written-inside-it.md), [ADR 0199](../docs/adr/0199-joins-support-racing-with-first-and-settling-with-each.md).

This chapter says how a message reaches a Handler, how Runs of one Script interleave, and how a Pump schedules the Scripts of a Group. The syntax of Handlers and of the statements here is in [chapter 2](02-grammar.md). What happens when something fails is in [chapter 6](06-errors-and-limits.md), and the Host calls that feed the scheduler are in [chapter 9](09-embedding.md).

## Scripts and Runs

- **A Script is an actor.** It has one FIFO mailbox and never executes two steps at the same instant. A new Run may start while other Runs of the same Script are suspended ([ADR 0004](../docs/adr/0004-scripts-are-actors.md)).
- **A Run** is one execution in a Script. It starts when the Script takes a message from its mailbox for dispatch, before selecting a Handler Clause ([ADR 0010](../docs/adr/0010-normative-lowering-onto-a-stack-abstract-machine.md)). An independent [Function Value call](#function-values-in-another-script) starts a Run in its Home Script. A plain call within a Run stays in that Run.
- **A Live Run** has started and has neither ended nor been discarded. Between Pumps it is ready, suspended, [parked](#queueing-policies) or preempted. A parked Run counts even before its clause body runs. A message still in the mailbox has no Run of its own.
- **Segments:** a Run is split into Segments by its Suspension Points. Runs of one Script interleave only there, so no other Run of the Script sees or changes its Script Variables in the middle of a Segment.
- **Preemption isn't suspension:** a Run preempted by its Fuel Slice, or by a TS Core yielding to its event loop, is still in the middle of its Segment. No other Run of its Script proceeds until that Segment ends.
- **Per Run:** locals and `it` belong to the Run. Script Variables belong to the Script and are shared by all its Runs.
- **Outcomes:** each Run that ends has exactly one outcome, which its `run end` report carries. A discarded Run has a [`run discarded` report](09-embedding.md#run-accounting) instead.

| Outcome | The Run |
| --- | --- |
| `completed` | reached the end of its Handler or Function Value body, a `return`, a `veto` or a `pass` |
| `errored` | ended with an uncaught error ([chapter 6](06-errors-and-limits.md#uncaught-errors)) |
| `limit fault` | exceeded a resource limit ([chapter 6](06-errors-and-limits.md#limit-faults)) |
| `effect failed` | a definite failure prevented Segment participant commit ([chapter 6](06-errors-and-limits.md#effect-failures)) |
| `cancelled` | was cancelled by `, replacing`, `CancelRun`, `cancel-delivery`, [Target cancellation](embedding/target-holds.md#terminal-outcomes) or [Causal Work cancellation](embedding/causal-work-cancellation.md) ([chapter 6](06-errors-and-limits.md#cancellation-and-stop)) |
| `unhandled` | found no Handler Clause that matched its message, nor a [Fallback Handler](#the-fallback-handler) clause |
| `dropped` | was ended at dispatch by a `, dropping` clause |

When Stop Script, disposal of the Script's owner or Reload discards a Run, the `stop` report also lists it ([chapter 9](09-embedding.md)).

## Handlers and dispatch

- **Clauses:** every `on m` Handler in a Script is a Handler Clause for the message `m`, and a message's clauses are tried in source order. A message is named by its Selector: `on move piece to square` is a clause for `move:to:`, never for `move` ([chapter 2](02-grammar.md#argument-labels)).
- **Dispatch** tries each clause in turn. A clause matches when the message has as many arguments as the clause has parameters, each argument passes its parameter's Destructuring pattern, each argument fits its parameter's Clause Shape, if it has one, and then the Guard, if there is one, gives `true`. The first clause that matches runs, with its parameters bound. When none matches, the Trace records why dispatch skipped each one ([chapter 11](11-the-trace-and-conformance.md#clause-mismatches)).
- **No match:** if no clause matches, the Script's [Fallback Handler](#the-fallback-handler), if it has one, gets the message next. If nothing matches there either, the Run ends as `unhandled`, and the message goes on along the [Message Path](#the-message-path).
- **Charged to the Run:** dispatch is the Run's own code, so every clause it tries is charged to it by the Cost Model ([chapter 8](08-the-abstract-machine-and-the-cost-model.md)), even when no clause matches.
- **Clause Shapes:** `on handle inv is an Invoice` requires the argument to fit a kind or a named Shape in scope, read as after the expression `is a` ([chapter 7](07-libraries-and-the-standard-library.md#shape-declarations)). A Clause Shape tests the whole argument, so after a pattern it tests what the pattern destructured: `on handle {amount: a} is an Invoice`. A mismatch means the clause doesn't match, as a Guard's `false` does, so dispatch goes on to the next clause and then the Fallback Handler, and a plain call raises `no match`. Each Clause Shape is tested and charged exactly as a Guard of only `where p is a S` would be, so it needs no cost row of its own ([ADR 0171](../docs/adr/0171-a-handler-clause-may-require-a-shape-of-a-parameter.md)). `is not a` in a head is the load error `negated shape`: write it as a Guard.
- **Never suspends:** dispatch, Guards and the walk along the Message Path never suspend.
- **Guards** may call Built-ins, and nothing else: no Script or Library function and no Function Value. Of a Host Object's properties, a Guard may read only its id (`where the id of item is "object-slot-183"`), and it may call `isDisposed` and `objectKind`. The loader checks this.
- **An error in a Guard** skips the clause, and dispatch goes on to the next one. `try`, `on error` and the reports never see it. The Trace records the skip and the error's code.
- **Imported Handlers are never entry points:** a message never runs a Handler a Script imported from a Library, and a Library never joins a Message Path ([ADR 0020](../docs/adr/0020-scripts-share-code-through-stateless-libraries.md)).

> **Example.**
>
> ```talk
> on handle {type: "invoice", amount: a} as inv where a > 1000
>   send review with inv to approvals
> end handle
>
> on handle {type: "invoice"} as inv
>   send file with inv to ledger
> end handle
> ```
>
> An invoice for 2000 runs the first clause. One for 50 fails the first clause's Guard and runs the second.

### Calling a Handler by name

- **Resolution:** a Command Call (`greet "Ann"`, `move knight to "e4"`) resolves, by its Selector, to a Handler of the Script itself, then to an imported one, then to a [Host Command](#calling-a-handler-by-name). Only if none exists is it sent up the Message Path from the parent of `me`'s object, as `send` would send it, and with `and wait` as `send … and wait`. Since a name clash between the two is a load error, the order never breaks a tie.
- **A plain call:** a Command Call to a Handler of the Script, or an imported one, runs in the caller's Run, through the same clause dispatch. If no clause matches, it raises `no match`. Its errors unwind straight into the caller ([ADR 0017](../docs/adr/0017-errors-are-plain-maps-raised-with-throw-and-caught-by-destructuring.md)).
- **The result** of a Command Call, the value its Handler returns, is left in `it` and in its Result Target if supplied. A call sent up the Message Path may take a target only with explicit `and wait`; otherwise it is `missing and wait` at the command name. The target never changes the resolution order or makes a call wait implicitly.
- **Host Commands:** an Operation declared `command` ([chapter 9](09-embedding.md#capabilities)), in a Grant the Script holds, may be called as a Command Call by its name with comma-separated arguments, so `hide welcomeText` calls `folio`'s `hide` as `tell folio to hide welcomeText` does. It is an Operation call in the caller's Run, never a message, and it never climbs: it is checked, charged and traced as any Operation call, and its errors are raised at the call. It follows its Operation's mode: a fire-and-forget one leaves `it` unchanged, an immediate one leaves its result in `it`, and a suspending one is written `name … and wait`. Writing `and wait` on one that doesn't suspend, leaving it off one that does, or giving a fire-and-forget Host Command a Result Target is the load error `wrong mode`. An immediate or suspending Host Command accepts a Result Target as `ask` does. A Handler of the Script with the same Selector takes the call instead, while an imported name that clashes with a Host Command, or two of the Script's Grants offering the same one, is a load error ([ADR 0094](../docs/adr/0094-host-commands-are-command-call-spellings-of-granted-operations.md)).
- **Labelled Host Commands:** an Operation marked `command` that declares `labels` has a second spelling, its labelled call, whose Selector is its name followed by its labels: `world`'s `move` with `labels = ["to"]` answers both `move a, b` (`move`) and `move a to b` (`move:to:`). Each Selector resolves on its own, and one the Operation doesn't spell, such as `move a at b`'s `move:at:`, resolves as it always has, so with no Handler it climbs the Message Path: a Handler `on move piece to square` takes `move a to b`, while `move a, b` still calls the Operation, and the clash rules apply to each Selector. A labelled call that leaves out Optional arguments has the Selector of the labels it writes (`move a` for `move`), so `play` with `labels = ["on", "with"]` and two Optional arguments answers `play`, `play:on:`, `play:with:` and `play:on:with:`, and a left-out argument is Nothing ([ADR 0115](../docs/adr/0115-operation-declarations-may-declare-argument-labels.md), [ADR 0160](../docs/adr/0160-a-labelled-operation-call-may-skip-an-optional-argument.md)).
- **Called function-style** (`f(x)` or `the f of x`), a Handler, like a function, may never suspend. Reaching a possible Suspension Point through one is a load error.

### Replies

- **A Handler's result** is the value of the `return` that ends it. A bare `return`, reaching `end` and `veto` all give Nothing.
- **The reply** to a `send … and wait`, a `Request` or a Function Value call is the result of the Run that ends the message. A Run that passes the message doesn't end it, so the reply comes from further up the Message Path.

## The Message Path

- **Owning Scripts:** a Host Object has at most one Owning Script, set when that Script is loaded. The Core holds each object's parent, and the Host changes it with `setParent` ([ADR 0016](../docs/adr/0016-messages-reach-scripts-through-core-owned-object-parents.md)).
- **Delivery to an object:** a message addressed to an object goes to the mailbox of its Owning Script, or else to that of its nearest ancestor that has one. If no ancestor has one, the message is reported as `unhandled`, and what that means is up to the Host, for each kind of object.
- **Walked at dispatch:** the path is read from the parents the Core holds when the scheduler selects the message for dispatch, before observing any `wait for` or starting a Run. A [held message](embedding/target-holds.md#scheduling) stays in its current mailbox until eligible for selection, even if its Target changes parent. A disposed object drops out of the chain, so the walk skips to its parent. A Host Delivery addressed to a [retired object](embedding/target-retirement.md#host-sends) is refused instead and never walks. An object-addressed message waiting in a mailbox follows its object if the object moves. If its nearest Owning Script has changed, the message leaves the old mailbox and joins the new one at its tail, keeping its Target, delivery and reply ids. This move starts no Run and spends no Fuel; the new Script dispatches it on its own turn. If there is no remaining Owning Script, the message is `unhandled` without a Run. A Run already started, including one preempted during dispatch or parked by a Queueing Policy, stays in its Script.
- **Moved-message admission:** moving an already admitted message is not a new admission: it joins the destination mailbox even past its depth, like a Host Delivery drained after its depth was checked. New sends and climbs still check depth. A moved or climbed message uses the receiving Script’s limits, with each Host override applied as an additional cap; it can never loosen those limits.
- **Climbing:** when a Run ends `unhandled`, or its Handler reaches `pass` or `pass any message`, the message goes on from the parent of the object whose Owning Script received it. It goes to the mailbox of the next Owning Script up the path, behind the messages already there. While waiting there, the message reads its path from the current parent of the last object whose Owning Script handled it; it does not restart from the Target. If that mailbox is full at the climb, the climb ends: the Trace records a `note`, and the message is reported as `unhandled`.
- **The end of the path:** a message that climbs past the last object with an Owning Script is reported as `unhandled`. A `send … and wait` or `Request` for it fails with `send failed`, reason `unhandled`.
- **Messages to a Script:** a message addressed to a Script rather than an object (`script.Deliver`, or a `send` to a Script) goes to that Script's mailbox. If it isn't handled, it climbs from the parent of the Script's owner. A Script with no owner reports it as `unhandled`.

### `me`, `the target` and `pass`

- **`me`** is the object the Script owns, or Nothing if it owns none.
- **`the target`** is the object the message was delivered to. It stays the same all the way up the path. For a message sent to a Script, `the target` is the receiving Script's owner, or Nothing if it has none.
- **`pass m`** ends the Run as `completed` and sends the message on up the path, as if no clause had matched. `m` must be the message the Handler handles, or it is a load error. A labelled message is named by its words, without parameters: `pass move to`.
- **Where they can't go:** `pass` and `the target` are load errors inside a Lambda ([ADR 0025](../docs/adr/0025-lambdas-are-first-class-function-values-that-run-in-their-home-script.md)), and `me`, `the target` and `pass` are load errors in Library code ([ADR 0020](../docs/adr/0020-scripts-share-code-through-stateless-libraries.md)).

> **Example.**
>
> ```talk
> on keypress k
>   if k is "escape" then closeDialog else pass keypress
> end keypress
> ```

### The Fallback Handler

A Script's Fallback Handler, `on any message m`, takes the messages none of its Handler Clauses matches ([ADR 0064](../docs/adr/0064-a-fallback-handler-receives-messages-no-clause-matches.md)).

- **When it runs:** after dispatch has tried every clause for the message's Selector and none matched, including when the Script has no Handler for it, and before the message climbs. An explicit `pass m` in a named clause skips the Fallback and climbs at once.
- **Which messages:** a message sent to an object or to a Script, by a `send`, a Host Delivery or Request, or a climb, may reach it, in each Script on its path. A [Broadcast](#broadcast), a [Decision](#decisions) and an `error` message never do, anywhere on their path: they dispatch as if the Script had no Fallback. Neither does a local Command Call, which still raises `no match`, nor a Function Value call, which has no clauses.
- **The message:** `m` is bound to the map `{name, args}`, as `wait for`'s `it` gives it: the Selector as text, and the arguments as a list.
- **Clauses:** a Fallback may have several clauses, each with one Destructuring pattern on the message map, an optional Clause Shape and an optional Guard, tried in source order after the named clauses, by the same rules. If none matches, the Run ends `unhandled`. Each clause may have a [Queueing Policy](#queueing-policies). `, deciding` and `, during` on a Fallback are load errors (`bad suffixes`), and so is a Fallback in a Library (`not in a library`).
- **Ending the message:** a Fallback Run that doesn't pass ends the message, with the Run's outcome, and its result is the [reply](#replies). `pass any message` ends the Run as `completed` and sends the message on up the path unchanged, as `pass` does. In a Fallback, `pass` must name `any message`, and `pass any message` outside one is a load error (`wrong message`).
- **Forwarding:** with a [computed name](#sending) and a spread, a Fallback can forward a message whose Selector and argument count it doesn't know.

> **Example.**
>
> ```talk
> on any message {name: n, args: a} where n begins with "debug"
>   send (n) with ...a to logger
> end any message
>
> on any message m
>   say "I don't know how to " & the name of m
> end any message
> ```

### Broadcast

- **Who gets it:** `group.Broadcast` delivers a message only to the Scripts that want it when the Broadcast is drained: those with a Handler for it, or a `wait for` pending on it. A [Fallback Handler](#the-fallback-handler) doesn't make a Script want it. Scripts that don't want it pay nothing.
- **Recipients** are taken in the order their Scripts were loaded into the Group. Each gets its own Delivery id under one broadcast id. The [drain Report](09-embedding.md#broadcast-drain-reports) lists those ids. The Trace records the recipients unless the input was [recorded before selection](embedding/causal-work-cancellation.md#trace-and-replay).
- **It never climbs:** a Broadcast is never reported as `unhandled` and never climbs a Message Path. A recipient none of whose clauses matches never runs its Fallback.

## Sending

- **`send m with args to x`**, or `send to x: m args` with the receiver first, puts the message at the back of the receiver's mailbox and returns at once. The target-first form takes [Argument Labels](02-grammar.md#argument-labels), so `send to board: move knight to "e4"` sends `move:to:` with two arguments. It isn't a Suspension Point. The receiver is `me`, another Script of the Group, or a Host Object. A Host Object of kind `peer` is a Peer, and a `send` to it is a [Remote Send](#remote-sends) to a Script in another Group.
- **A computed name:** `send (e) with args to x` sends the message whose name is the text `e` gives: a Name such as `"greet"`, or a Selector such as `"move:to:"` with one argument for each part. So `send (the name of it) with x to log` forwards a one-argument message that `wait for` saw. The name is checked before the receiver, and before anything is sent. A name that isn't text raises `wrong kind`, with `expected` `"text"`. Text that isn't a Name or a Selector, or that is `all` or a Reserved Word, or a Selector with a part count other than the number of arguments, raises `bad message name`, with `name` and `arguments`. A well-formed name that no Handler takes climbs the [Message Path](#the-message-path) like any other message. Only the receiver-last form computes its name, since a Selector already holds its labels ([ADR 0057](../docs/adr/0057-a-send-may-compute-its-message-name.md)).
- **A spread:** in the receiver-last form, `...e` in the `with` list stands for the items of the list `e`, in order, anywhere in the list and as often as in a list literal. So `send (the name of m) with ...(the args of m) to other` forwards a message with any number of arguments. A spread value that isn't a list raises `wrong kind`, with `expected` `"list"`, before the name is checked. A computed name is then checked against the total number of arguments ([ADR 0064](../docs/adr/0064-a-fallback-handler-receives-messages-no-clause-matches.md)).
- **Order:** mailboxes are FIFO, so two messages from one sender to one receiver are dispatched in the order they were sent.
- **Never nested:** the receiver never runs inside the sender. A `send` to `me` goes through the mailbox too. In a Script that owns no object, where `me` is Nothing, `send … to me` sends to the Script itself.
- **A full mailbox:** a `send` that finds the receiver's mailbox full raises `mailbox full`, with `to`, at the `send`, even one that doesn't wait. Nothing is sent. `to` is the receiver as the `send` named it: a Host Object, `me`'s object included, or a Script's name as text, since a Script isn't a value.
- **Naming a Script:** in a `send`'s receiver, a Name that resolves to nothing else ([chapter 4](04-expressions-and-statements.md#resolving-a-name)) names a Script of the Group by its name, even one loaded later. Whether the Group holds it is checked when the message is sent.
- **A disposed object:** a `send` to a disposed Host Object, including a [retired](embedding/target-retirement.md) one, raises `object gone`, with `object`, before anything is sent. So does a `send` to a Script the Group doesn't hold, with `object` its name as text.
- **`send … and wait`** sends the same way, then suspends until the message is ended. The reply is left in `it` and in the Result Target if supplied, as `send m to x into reply and wait` or `send to x: m into reply and wait`. A target without `and wait` is the load error `missing and wait` at `send`. If no reply comes, the Run raises `send failed`, with `reason`: the outcome of the receiver's Run (`errored`, `limit fault`, `effect failed`, `cancelled`, `unhandled` or `dropped`), or `stopped`, and for a Remote Send also `unreachable` or `mailbox full`. For `errored`, `error` is the receiver's error map ([chapter 6](06-errors-and-limits.md#errors-across-scripts)).
- **The receiver's limits:** a Run started by a Script's own `send` runs on the receiving Script's limits.
- **Cancelling the sender** never cancels the receiver. It keeps running, and its reply is dropped. The same holds when the sender's wait runs out with `timeout`, or when the send is an abandoned Join Member.

### Remote Sends

A Peer is a Host Object of the Core-fixed kind `peer`, standing for one Exposed Script in another Group, on this Host or another. A Script gets one from the `peer` Standard Capability's `reach` or `expose` ([chapter 7](07-libraries-and-the-standard-library.md#peer)), or handed over inside a Remote Send, and holding it is permission to send to it ([ADR 0155](../docs/adr/0155-a-peer-may-travel-inside-a-remote-send-and-holding-it-is-authority.md)). A `send` to it is a **Remote Send** ([ADR 0153](../docs/adr/0153-a-send-to-a-peer-is-a-remote-send-answered-like-an-operation.md)).

- **An Operation underneath:** a plain `send` to a Peer is the `post` Operation of the sending Script's `peer` Grant, and `send … and wait` is that Grant's `call`, each with the Peer, the message's Selector as text and its arguments as a list. Every rule for a call to that Operation applies: its cost, its `call` record in the Trace, a `call` answered as a Host Input, Join Members, Timeout Blocks, `MaxWait`, cancellation and abandonment. Only these differ from a call written with `tell` or `ask`: the reply also goes into the `send`'s Result Target, and a failure is raised as the Host gives it.
- **One Grant:** a Script holds at most one Grant of `peer`, so the Grant is always known. A Peer may be passed between Scripts of a Group like any Host Object, and each sends to it through its own Grant. A Script whose `peer` Grant is revoked or leaves out the Operation raises at the `send` as a call to that Operation would, and one with no `peer` Grant raises `out of domain`, with `function` `"send"` and `value` the Peer.
- **The same checks first:** a computed name, a spread and a disposed Peer are checked as for any `send`, in the same order, and a disposed Peer raises `object gone`. The arguments must then be data the Value Encoding carries: a Function Value raises `not encodable` from the Operation's Shape check, and a Host Object other than a Peer raises `not encodable`, with `kind` `"object"` and `path` locating it. A Peer may sit at any depth in them, and in the reply.
- **Never local:** a Remote Send never joins a mailbox of the sender's Group, never climbs a Message Path, and never raises `mailbox full` at the `send`. A plain one learns nothing more after it is sent.
- **At most once:** the Host delivers a Remote Send at most once, and never sends it again, after a restore included ([chapter 10](10-save-and-restore.md#settling-pending-calls)).
- **The reply:** the Exposed Script's Run's result answers `call`. If none comes, `call` fails with `send failed`, with the `reason` and `error` the receiving Host's `Request` gave, `mailbox full` when the receiver refused it as `MailboxFull`, `not exposed` when its exposure was withdrawn, or `unreachable` when it couldn't be delivered or its reply couldn't come back.
- **The caller:** the Run a Remote Send starts may ask its `peer` Grant's `caller` for the Caller Identity, which the receiving Host vouches for. Every other Run gets Nothing ([ADR 0154](../docs/adr/0154-a-remote-sends-caller-identity-is-vouched-for-by-the-receiving-host.md)).
- **Only `send`:** a Command Call up the Message Path, a Function Value call, a Broadcast and a Decision never cross to a Peer.

### Function Values in another Script

A Function Value runs in its Home Script ([ADR 0025](../docs/adr/0025-lambdas-are-first-class-function-values-that-run-in-their-home-script.md)).

- **From the Home Script,** a call is an ordinary call in the caller's Run.
- **From another Script,** a call is a message to the Home Script. It goes into the Home Script's mailbox, and runs there as a Run on the Home Script's Fuel, Segments and Grants. It is always a possible Suspension Point, so it must be written `f(x) and wait`, and without `and wait` it raises `would suspend`. It fails as `send … and wait` does, and has no Handler Clause, so it runs concurrently.
- **A stale value** raises `function gone` before anything is sent.

## Suspension Points

- **The Suspension Points** are `wait`, `wait for`, `send … and wait`, a call to a suspending Operation (`ask … and wait`), a Command Call to a Handler that may suspend (`name … and wait`), a Function Value called with `and wait`, and the closing `end` of a Join. A Join is marked by its `wait for all`, `wait for first of` or `wait for each of` head; its closing `wait` suffix is optional. Every other Suspension Point is written with `wait` at the point itself, so every possible Suspension Point remains known when the Script loads ([ADR 0004](../docs/adr/0004-scripts-are-actors.md), [ADR 0025](../docs/adr/0025-lambdas-are-first-class-function-values-that-run-in-their-home-script.md), [ADR 0199](../docs/adr/0199-joins-support-racing-with-first-and-settling-with-each.md)).
- **Checked both ways:** `ask … and wait` on an immediate Operation, and `ask` without it on a suspending one, are load errors. So are `name … and wait` for a Handler that can't suspend, and a Command Call without it to one that may. `and wait` on a Function Value that can't suspend is allowed, since the loader can't know which value a variable holds, and then it doesn't suspend.
- **May suspend:** the loader infers which Handlers may suspend over the call graph, including imported Handlers, and reaches a fixpoint for recursion. A Lambda whose body holds a Suspension Point is may-suspend, and the flag is part of its value.
- **Never suspend:** functions, Handlers called function-style, Guards, dispatch and Built-ins. A call without `and wait` never suspends.
- **`finally`** blocks may contain no Suspension Point, checked at load ([chapter 6](06-errors-and-limits.md#catching)).
- **Scripts that never suspend:** a Host may load a Script with `forbidSuspension`, and then the Script may hold no possible Suspension Point at all, checked at load ([chapter 9](09-embedding.md#loading-and-libraries)). `wait 0 bars` and `and wait` on a Function Value that turns out not to suspend count, since the rule is about what the source could do.
- **Waiting on an answer:** a suspending Operation call waits at most its Operation's `maxPending`, or else the Script's `MaxWait`. A `send … and wait`, and a call to a Function Value in another Script, wait at most `MaxWait`. When the time runs out, the call is abandoned and the Run raises `timeout` ([chapter 6](06-errors-and-limits.md#limits)).
- **Inside a Timeout Block,** every Suspension Point also waits at most until the block's deadline, and the earlier deadline wins ([Timeout Blocks](#timeout-blocks)).

## Waiting

### `wait` for a time

- **`wait d`** suspends the Run for the exact duration `d`. A Musical Quantity waits [on the Transport](#wait-in-musical-units) instead. Anything else that isn't an exact duration Quantity raises `wrong kind`: a Quantity of another Unit Kind, or a calendar duration, with `expected` `"s"` and `got` its Unit, and anything else with `expected` `"quantity"`.
- **Its deadline** is the Clock reading of the Pump in which the `wait` ran, plus `d`. It fires at the first later Pump whose Clock reading is at or past the deadline, so it never resumes in the Pump that started it, even for `wait 0 s`.
- **Outside the Clock range:** a deadline is a mathematical count of microseconds, not construction or arithmetic of an Instant value. A valid exact duration still suspends and pays the instruction's charge when its deadline lies outside years 0001–9999. The full deadline is retained for timer ordering, cancellation, earlier Timeout Blocks and save/restore. One beyond the latest Clock reading cannot fire on a valid Clock; one before the earliest reading is already due, but still resumes only in a later Pump. Inspect and the Trace omit a deadline that cannot be represented as an Instant. The Pump's next deadline omits an unreachable future deadline; for an already-due deadline before the Clock range, it gives the current Pump's Clock reading, requesting another Pump at that reading.
- **A computed duration:** `d` is any expression, so a duration may come from a Constant, a variable or arithmetic. The Unit belongs to the value, and a plain number takes one with `as`. A Unit word binds tighter than `/`, so `1/4 s` is `0.25 1/s`, and a quarter second is `1 s / 4`. The same holds for a `wait for` timeout and an `after` branch.
- **In Libraries:** Library code may use `wait d` ([ADR 0020](../docs/adr/0020-scripts-share-code-through-stateless-libraries.md)).

> constant tick = 1 s / 4
>
> on pace
>   wait 15 * tick
>   wait for go or 3 * tick
>   put 1 into n
>   wait n as s
> end pace

### `wait` in Musical Units

- **`wait q`** with `q` in `bar` or `beat` suspends the Run until the Host's Transport reaches the `q`th bar or beat line after now ([ADR 0166](../docs/adr/0166-scripts-wait-in-musical-units-counted-on-the-hosts-transport.md)). The Core doesn't turn it into a deadline. It calls the Group's [musical clock](09-embedding.md#the-musical-clock), and the Run resumes when the Host answers.
- **Its count** is a whole number, 0 or more. `wait 0 bars` doesn't suspend and calls nothing. A fraction or a negative count raises `out of domain`, with `function` `"wait"` and `value` the Quantity.
- **No musical clock:** in a Group whose Host supplies none, it raises `no musical time` before suspending.
- **The line it ends on:** the Host counts lines, not seconds, so a tempo change during the wait stretches or shrinks what is left. A wait that starts exactly on a line doesn't count that line. The Host may answer a little before the line, as Folio answers one lead early.
- **Elsewhere:** only a plain `wait` takes a Musical Quantity. A `wait for` timeout, an `after` branch, a Timeout Block and `MaxWait` still take exact durations, and a Musical Quantity there raises `wrong kind` with `expected` `"s"`.
- **`it`** is left alone, as for any `wait`.
- **Ending early:** Stop, Reload and cancellation abandon the pending call, as they do any other, and a Timeout Block's deadline ends it with `timeout`. The musical clock's Operation has no `maxPending`, and `MaxWait` doesn't apply.

> on drumPart
>   loop "bd [hh hh] sd hh" on drums
>   wait 8 bars
>   loop "bd hh sd hh, - - - cp" on drums
> end drumPart

### `wait for` a message

- **A one-shot subscription:** `wait for m p1, p2` suspends until a message `m` whose arguments pass the patterns reaches the Script. As for a Handler Clause, the message has exactly as many arguments as the event has patterns, so `wait for ready` matches only a `ready` with none. Only a message that is dispatched after the wait began can match. Nothing is buffered, so a missed message stays missed.
- **It observes:** when a message is dispatched, every eligible pending `wait for` in the Script that it matches becomes ready, in the order the waits began, and then the message goes to the Handler Clauses as usual. A `wait for` never consumes a message.
- **`from x`** evaluates `x` once when waiting begins. A Host Object requires the message’s Target to be that same object, including for a message sent to a Script whose owner is the Target. A Name that names a Script requires that Script to be the sender, as a `send`'s receiver names a Script ([Sending](#sending)). Any other value raises `wrong kind`, expected `object`, before the wait starts. A Peer, which no message ever comes from, raises `out of domain`, with `function` `"wait for"` and `value` the Peer. Each block branch keeps its own evaluated filter.
- **`it`:** a `wait for` that matches leaves the message in `it`, as the map `{name, args}`: its Selector as text (`"move:to:"`, or `"move"` for a message with no labels) and its arguments as a list.
- **A timeout:** `wait for m or d` stops waiting after the exact duration `d`, with the same deadline rule as `wait`, and leaves Nothing in `it`. A `wait for` with no timeout can wait for ever. `MaxWait` doesn't apply to it.
- **The block form:** `wait for` at the end of a line takes `when` branches, each an event with an optional Guard, and `after` branches, each a duration. The first branch to fire runs its body, the others are cancelled, and the Run goes on after the closing `end` (optionally `end wait`). A `when` that fires leaves its message in `it`, and an `after` leaves Nothing. When one message matches several `when` branches, the first in source order fires. When several `after` branches are due at the same Pump, the one with the earliest deadline fires, and of equal deadlines, the first in source order.
- **A Guard:** `wait for m where g` matches only a message for which `g` holds, as a `when` branch's Guard does. It goes after any timeout: `wait for m or d where g` ([ADR 0109](../docs/adr/0109-a-one-line-wait-for-takes-a-guard-after-its-timeout.md)).
- **Guards** on a one-line `wait for` and on `when` branches follow the rules for Handler Guards. An error in one means the wait, or the branch, doesn't match.
- **Decisions:** a `wait for` that takes a Decision allows it at once ([ADR 0031](../docs/adr/0031-a-decisions-verdict-is-sealed-at-the-end-of-its-first-segment.md)).
- **In Libraries:** a `wait for` in Library code observes the Script whose Run executes it, through any number of Library calls. A `from` there may not name a Script, since a Library is compiled apart from any Group (`not in a library`), but may take a Host Object as a value ([ADR 0113](../docs/adr/0113-library-code-may-wait-for-messages-to-the-calling-runs-script.md)).

> **Example.**
>
> ```talk
> on awaitPayment order
>   put the id of order into orderId
>   send pay with order to payments
>   wait for
>     when paid {order: o} where o = orderId then
>       ship order
>     when failed {order: o, reason: r} where o = orderId then
>       send refused with r to customer
>     after 2 min then
>       cancelOrder order
>   end wait
> end awaitPayment
> ```

## Joins

A Join—`wait for all … end`, `wait for first of … end` or `wait for each of … end` (optionally `end wait`)—starts several calls from one Run and suspends once, at its closing `end` ([ADR 0026](../docs/adr/0026-a-join-starts-several-calls-from-one-run-and-suspends-once.md), [ADR 0199](../docs/adr/0199-joins-support-racing-with-first-and-settling-with-each.md)). All three modes share the same body rules, call ids, abandonment, `MaxJoin`, Timeout Block and load-error rules, and differ in how they settle at the closing `end`:

- **Members:** every `ask … and wait` and `send … and wait` that the Join's body reaches is a Join Member, including inside `if`, `repeat` and `match`. A call inside a Lambda in the body belongs to the Lambda. Each member is started where it stands and isn't waited for, and it leaves `it` unchanged. Plain `send`, `tell` and immediate `ask` run where they stand, as anywhere else.
- **Call ids** are given to members in start order, like any call's.
- **`wait for all` (fail fast):** suspends until every member answers. `it` is the list of their answers in start order, whose length is the number of members started (which can vary at run time). Each answer is converted and charged when the Run resumes, in start order; early answers count toward Persistent State while the Run waits. Of the member failures that arrived before the Join's closing `end`, the earliest-started member's is raised there; after the Join suspends, the first member failure to arrive resumes the Run and is raised at its closing `end` ([chapter 6](06-errors-and-limits.md#joins)), and the members still pending are abandoned in start order.
- **`wait for first of` (racing):** resumes on the first member to **succeed**, sets `it` to that winning answer, and abandons every remaining pending member in start order. Replies that arrived before the Join's closing `end` (during a preempted body) replay in start order, so the earliest-started succeeding member wins; once suspended at `end`, the first member to succeed in Pump order resolves the Join immediately. Only the winning member's answer is converted and charged at resume. Because pending siblings are already abandoned when the winning answer arrives, a declared return-Shape failure (`host error`) on the winning answer raises `host error` (with `index`) at `end`. If every member fails, the Join raises the earliest-started member's error map (with `at` at `end` and `index`); while waiting, the Run retains at most the earliest-started failure seen so far toward Persistent State, discarding later-started failures immediately.
- **`wait for each of` (settled):** never fails fast. It suspends until every started member has answered or failed, then sets `it` to a list of outcome maps in start order: `{ok: true, value: v}` for a succeeded member and `{ok: false, error: e}` for a failed member. Every answer or failure `Data` is converted and charged in start order at resume, and retained early answers and failure data/errors count toward Persistent State while waiting. Each `e` carries the same error map fields a raised Join error carries, including `at` (at `end`) and `index` (its 1-based start position). A resume-time return-Shape failure (`host error`) settles that member as `{ok: false, error: e}`; Limit Faults remain uncatchable Segment rollbacks.
- **Member Result Targets:** a member may name a Result Target in any Join mode. Starting it leaves both `it` and that target unchanged. In `wait for all`, when all members succeed, after converting and charging every answer and reserving all target-write charges, write the reached members' targets in start order before setting `it` to the answers list. In `wait for first of`, when a winner succeeds, after converting and charging only the winner's answer and reserving only its target-write charge (if any), write only the winning member's target before setting `it` to the winning answer; losing members write nothing. In `wait for each of`, when every member has settled, after converting and charging every answer or failure `Data` and reserving all target-write charges, write each reached member's target with its outcome map (`{ok: true, value}` / `{ok: false, error}`) in start order before setting `it` to the outcome list. No Suspension Point or Script Error separates the target writes from setting `it`. A skipped member writes nothing; in `all` and `each`, a target used by several started members ends with the last-started member's value, regardless of reply order. An immediate call's writes during the body are ordinary writes and may be overwritten by these later member assignments. A failed start, body error, raised Join failure (`all` fail-fast, `first` all-failed or `no winner`), timeout or abandonment writes none of the member targets, including members that answered early. The enclosing body owns the locals; the Join creates no scope. This extends [ADR 0112](../docs/adr/0112-an-ask-may-name-a-result-target.md) and [ADR 0114](../docs/adr/0114-result-targets-apply-to-result-producing-calls.md) as recorded in [ADR 0199](../docs/adr/0199-joins-support-racing-with-first-and-settling-with-each.md).
- **No members:** a `wait for all` or `wait for each of` that starts no member sets `it` to `[]` at once, with no suspension and no Segment boundary. A `wait for first of` that starts no member raises `no winner` at the closing `end`, with no suspension and no Segment boundary.
- **Failing to start:** a failure to start a member (`mailbox full`, `capability revoked`, `capability disabled`, `object gone`, `wrong kind`, `bad message name`), or a `throw` in the body, raises at that statement in all three modes, and the members already started are abandoned once the error leaves the Join. When a `catch` outside the Join accepts the error, they are abandoned in start order before any `finally` block runs. A `catch` inside the body that accepts it leaves them pending. If nothing catches it, they are abandoned once the search ends, also before any `finally`.
- **Abandoned members:** an abandoned Capability call gets a cancellation signal on its `Call`, a context in Go and an AbortSignal in TS, which the Host may honour, and an answer that arrives later is ignored. An abandoned send member's receiver keeps running, and its reply is dropped. When an individual member times out without ending the Join—inside `wait for first of` or `wait for each of` while siblings remain pending, or while a Fuel Slice holds the Join's body in any mode—that member is abandoned at once without ending the Join.
- **Width:** starting a member past `MaxJoin` is a Limit Fault at that statement.
- **Each member** is charged Fuel as the same call outside a Join would be, pending members count toward Persistent State, and each member's own `maxPending` or `MaxWait` applies. A member's wait is set when the member starts, which fixes its place among waits with equal deadlines ([a Pump](#a-pump)), even when a Fuel Slice preempts the body before the Join suspends. Its deadline is live from then on, fires in step 3 of any Pump whose Clock reading reaches or passes it, and joins the pre-`end` start-order failure rule if it fires before the closing `end`.
- **Also in a Lambda:** a Join may sit in a block Lambda, which is then may-suspend.
- **Load errors in a Join's body:**
  - `wait`, `wait for` or a nested Join, since the Join's closing `end` is its only Suspension Point.
  - A Command Call written `name … and wait`, or `f(x) and wait`, since both may run in this Run. The fix is `send name … to me and wait`.
  - `return`, `veto`, `pass`, or an `exit repeat` or `next repeat` whose loop is outside the Join.
  - A member inside a `try` in the body. A `try` goes around the whole Join.
  - A Join with no member in its source.

> **Example.**
>
> ```talk
> on compare stations
>   wait for all
>     repeat for each s in stations
>       send allReadings with s to me and wait
>     end repeat
>   end wait
>   put it into perStation
> end compare
> ```

## Timeout Blocks

A Timeout Block, `with timeout of d … end` (optionally `end timeout`), sets one deadline for every Suspension Point written inside it ([ADR 0073](../docs/adr/0073-a-timeout-block-sets-one-deadline-for-the-waits-written-inside-it.md)).

- **The deadline:** `d` is evaluated once, when the block is entered, and anything that isn't an exact duration Quantity raises `wrong kind` as for [`wait d`](#wait-for-a-time). The deadline is the Clock reading of the Pump in which the block is entered, plus `d`. Entering the block isn't a Suspension Point.
- **What it bounds:** every Suspension Point in the block's source, outside the Lambdas written there: `wait d`, `wait for` in all its forms, `send … and wait`, `ask … and wait` and a Join's closing `end`. Each waits until the earlier of its own deadline and the block's. Of equal deadlines, the block's wins. `wait for`, which `MaxWait` never bounds, is bounded by the block.
- **Nesting:** an inner block whose deadline is later than an enclosing block's gets the enclosing one, so the earliest deadline in force wins, and of equal deadlines, the outermost block's.
- **When it runs out:** the deadline fires at the first Pump whose Clock reading is at or past it, in deadline order with the other timers ([A Pump](#a-pump)). What the Run waits on is abandoned as a call that times out is: a Capability call gets the cancellation signal on its `Call`, a `send … and wait`'s receiver keeps running and its reply is dropped, a `wait` or `wait for` stops waiting, and a Join abandons every member still pending, in start order. The Run then raises `timeout` with `deadline: true` at that Suspension Point ([chapter 6](06-errors-and-limits.md#errors-across-scripts)). A `wait for m or d` whose block runs out first raises, and doesn't leave Nothing in `it`.
- **Already past:** a Suspension Point reached after the deadline has passed raises `timeout` at once. It starts nothing and doesn't suspend, so no Segment ends. A `catch` inside the block that keeps going meets the deadline again at its next wait.
- **After the block:** its deadline no longer applies.
- **Also in Libraries and Lambdas:** a Timeout Block may sit in a function's or Lambda's block, and in Library code. A Lambda's own waits are bounded only by blocks written inside the Lambda.
- **Load errors:**
  - A Command Call written `name … and wait`, or `f(x) and wait`, in the block's source outside a Lambda. Its waits are written elsewhere, so the block couldn't bound them. The fix is `send name … to me and wait`.
  - A block with no Suspension Point in its source. A Join Member isn't one, so a Timeout Block can't sit in a Join's body.

> **Example.**
>
> ```text
> on compare stations
>   try
>     with timeout of 5 s
>       wait for all
>         repeat for each s in stations
>           send allReadings with s to me and wait
>         end repeat
>       end wait
>     end timeout
>     put it into perStation
>   catch {code: "timeout", deadline: true}
>     put nothing into perStation
>   end try
> end compare
> ```

## Queueing Policies

A Handler Clause's Queueing Policy says what happens when a message dispatches to it while an earlier Run of the same clause hasn't ended. The policy belongs to the clause, not to the message, and dispatch picks the clause first ([ADR 0016](../docs/adr/0016-messages-reach-scripts-through-core-owned-object-parents.md), [ADR 0026](../docs/adr/0026-a-join-starts-several-calls-from-one-run-and-suspends-once.md)).

- **No suffix:** the new Run goes on at once, and the clause's Runs interleave at their Suspension Points.
- **`, queued`:** if an earlier Run of the clause hasn't ended, the new Run parks right after dispatch, in a FIFO queue for its clause. When the clause's running Run ends, the first parked Run becomes ready, behind the `error` message an errored Run sends ([chapter 6](06-errors-and-limits.md#uncaught-errors)). The mailbox keeps flowing, dispatch Fuel is charged once, and a parked Run counts toward Persistent State.
- **`, dropping`:** if an earlier Run of the clause hasn't ended, the new Run ends right after dispatch, with outcome `dropped`.
- **`, replacing`:** every earlier Run of the clause that hasn't ended is cancelled ([chapter 6](06-errors-and-limits.md#cancellation-and-stop)), and then the new Run goes on.
- **`, deciding`** marks a clause that may hold a Decision's Verdict ([below](#decisions)). It isn't a Queueing Policy, and combines with `, dropping` or `, replacing`.
- **Combining suffixes:** a head has at most one of `queued`, `dropping` and `replacing`, and each suffix at most once. `, queued` with `, deciding` is a load error. `, during name` is allowed only on `on error` ([chapter 6](06-errors-and-limits.md#uncaught-errors)).
- **Foreign Function Value calls** have no clause, so they run concurrently.
- **Joins through `me`:** a Join that sends to `me` runs its members concurrently unless the target clause opts out. With `, queued` they run one at a time, and with `, dropping` or `, replacing` the Join fails fast with `send failed`.

> **Example.**
>
> ```talk
> on save doc, queued
>   ask storage to save doc and wait
> end save
>
> on search term, replacing
>   send query with term to index and wait
>   showResults it
> end search
> ```

## Decisions

A Decision is a Delivery by which the Host asks whether something may happen, and it is answered with a Verdict: allowed, vetoed or undecided ([ADR 0031](../docs/adr/0031-a-decisions-verdict-is-sealed-at-the-end-of-its-first-segment.md)). The Host calls, the reports and cancellation are in [chapter 9](09-embedding.md#decisions).

- **Through the mailbox:** a Decision goes through the FIFO mailbox like any Delivery. A suspended Run doesn't hold it up, and a preempted Run holds it up until that Segment ends.
- **Who decides:** the first `, deciding` clause the Decision dispatches to, on its Message Path, holds its Verdict.
- **Sealing:** the Verdict is sealed at the end of that Run's first Segment. `veto` seals it as vetoed. Reaching the first Suspension Point, or ending without a veto, seals it as allowed.
- **`veto` and `veto reason`** end the Run as `completed`, with result Nothing, and `finally` blocks run. The reason is any value, and a bare `veto` gives Nothing. In a Run that holds no open Verdict, such as one started by a plain `send` or a Host `Deliver`, `veto` just ends the Run, and the Trace records a `note`.
- **`pass`** in a `, deciding` Run hands the open Verdict up the Message Path with the message.
- **Undecided:** a deciding Run that errors, hits a Limit Fault, or is cancelled or stopped before the seal leaves the Decision undecided, with that outcome. A `, dropping` clause that drops a new Decision leaves it undecided, with outcome `dropped`. The Core never guesses allowed or vetoed.
- **Clauses without `, deciding`** allow the Decision at dispatch. If such a Run later passes, the message climbs as an ordinary one.
- **No Fallback:** a Decision never reaches a [Fallback Handler](#the-fallback-handler), anywhere on its path, so a child's Fallback can't allow a Decision before a parent sees it.
- **One Verdict per Decision:** an allow or a veto ends the Decision, so a parent never sees a Decision a child already decided. Reaching the end of the Message Path allows it, and `unhandled` is reported as usual.
- **`, replacing`** on a `, deciding` clause cancels only earlier Runs that are already past their seal.
- **Load errors:**
  - `veto` outside a `, deciding` Handler: in a function, a Lambda, a Library, or a Handler reached by a local call, Command Call or function-style.
  - A `veto` or `pass` in a `, deciding` Handler that some path from the Handler's start reaches through a possible Suspension Point.
  - `, queued` with `, deciding`.
- **Scripts can't start Decisions,** so there is no Script-to-Script veto.
- **Broadcast Decisions** go to every Script that wants the message, and settle once every recipient has sealed. The Verdict is vetoed if any recipient vetoed, undecided if none did but one was undecided, and allowed otherwise, including when there are no recipients. Every veto is reported, in recipient order.

> **Example.**
>
> ```talk
> on beforeMove m, deciding
>   if the to of m is in own then veto "Your own piece is on that square."
>   pass beforeMove
> end beforeMove
> ```

> **Rationale.** A Verdict bounded by one Segment is bounded by the per-Run Fuel limit, so it never waits on a Host answer, a timer or another Script, and needs no deadline of its own ([ADR 0031](../docs/adr/0031-a-decisions-verdict-is-sealed-at-the-end-of-its-first-segment.md)).

## The scheduler

A Group makes progress only inside a Pump ([ADR 0015](../docs/adr/0015-the-host-drives-the-core-through-a-pump.md)). The same Group, with the same Host Inputs, Clock readings, Fuel Slices and limits, interleaves identically and faults at the same instruction on every Core ([ADR 0004](../docs/adr/0004-scripts-are-actors.md), [ADR 0009](../docs/adr/0009-twin-cores-held-to-bit-for-bit-parity.md)).

### A Pump

A Pump does these steps, in order:

1. **Reads the Clock:** it takes its one Clock reading. A reading earlier than the last Pump's is the Host error `clock backwards`.
2. **Drains the input queue** in call order. A Delivery joins the back of its receiver's mailbox, even past its depth, since the depth was checked at the call ([chapter 9](09-embedding.md#deliveries)). An answer or a failure settles its call, which makes the waiting Run ready, unless it waits in a Join with members still pending.
   [Asynchronous charge requests](embedding/metered-operations.md#asynchronous-authorization) spend the pending call's shared Run allowance in this same FIFO drain. Acceptance does not make a waiting Run runnable; refusal ends it at its originating call. The complete batch drains before Fuel-cap and slice scheduling checks; accepted charges count toward this Pump and normal slice debt.
3. **Fires due timers:** every `wait`, `wait for` timeout, `after` branch, `maxPending`, `MaxWait` and Timeout Block whose deadline is at or before the reading fires, in deadline order, and of equal deadlines, in the order they were set. Each makes its Run ready, unless it is a Join Member whose timeout does not end the Join (including one whose Join's body is still preempted).
4. **Runs turns** until no Script has eligible work left, or every Script with eligible work has spent its Fuel Slice, or the Group's Fuel cap is spent.

The Group is Quiescent when the Pump returns.

### Work and turns

- **A Script's work** is one FIFO queue holding, in the order each became ready, the messages waiting for dispatch and the Runs ready to resume. Mailbox depth counts only the messages in it.
- **Ready:** a Run becomes ready when its `wait` fires, its `wait for` matches or times out, its call is answered, fails or times out, its Join settles or fails, it leaves its clause's queue, or it is cancelled while it isn't running, so that its cleanup runs in a turn ([chapter 6](06-errors-and-limits.md#cancellation-and-stop)).
- **Between Pumps:** [Causal Work cancellation](embedding/causal-work-cancellation.md#deadline-and-readiness) removes selected work, including preempted and held Runs. Promotion can make a surviving Run ready. Its turn waits for a Pump.
- **Eligibility:** [Target Holds](embedding/target-holds.md#scheduling) skip blocked messages and new Segments in place. A preempted Segment keeps its exclusive turn. Apply the same eligibility test to pending observers before testing their branches.
- **A turn:** Scripts take turns in the order they were loaded into the Group. In its turn, a Script with eligible work takes the first eligible item in its queue, dispatches it or resumes it, and runs that Run until it ends, suspends or is preempted. Then the next Script with eligible work takes its turn, round and round.
- **A preempted Run** stays at the head of its Script's queue, and resumes before anything else of that Script, in a later Pump.
- **Messages sent during a Pump** join their receiver's queue at once, so a message sent to a Script can be dispatched in the same Pump.

### Fuel Slices

- **Per Script, per Pump:** a Pump's Fuel Slice counts the Fuel each Script's Runs spend in that Pump, including pending `wait for` test bodies. When a Script's slice is spent, its running Run is preempted before its next instruction, and the Script takes no more turns in that Pump. A Run inside a `set` through a property's value is preempted only once that `set` writes its property or raises ([ADR 0135](../docs/adr/0135-set-writes-a-path-below-a-host-object-property-as-one-crossing.md)).
- **Observation before dispatch:** when a Script takes a message from its work queue for dispatch, observation checks every eligible pending `wait for` in the order the waits began, and each wait's eligible `when` branches in source order until one matches. Observation finishes before any instruction of the incoming Run, without slice or cap preemption within a test body or between waits. All test Fuel, including failed tests, counts in that Pump, against the receiving Script's slice and the Group cap; its slice overrun becomes that Script's debt. A test runs within its waiting Run's Fuel and allocation limits; one that can't cover a charge stops that wait's observation, doesn't take a Decision, and makes the waiting Run ready to fault at its `wait for` ([chapter 8](08-the-abstract-machine-and-the-cost-model.md#the-event-table); [ADR 0214](../docs/adr/0214-guard-tests-run-within-the-waiting-runs-limits.md)). If observation spends the slice or cap, an incoming Run with instructions left to execute is preempted before its first instruction and stays at the head of the work queue, ahead of any Runs observation made ready. Continuing that Run does not observe the message again. An incoming Run needing no instructions still ends as `unhandled`; an internal `error` message with no `on error` clause is still discarded after observation ([chapter 6](06-errors-and-limits.md#uncaught-errors)). A message rerouted to another Script before dispatch is observed and charged only there ([Message Path](#the-message-path)).
- **Debt:** the whole charge of an instruction applies at it ([ADR 0010](../docs/adr/0010-normative-lowering-onto-a-stack-abstract-machine.md)), so a Script can overrun its slice. The overrun is carried to the Script's next Pump as debt, which reduces that Pump's slice. A debt larger than a slice uses the whole slice, and the rest carries on.
- **No slice:** a Fuel Slice of 0 means no slicing. The Run still stops at its Fuel limit.
- **The Group's Fuel cap** counts the Fuel all the Group's Scripts spend in one Pump. When it is spent, the running Run is preempted before its next instruction, and the Pump ends.
- **In the Trace:** every preemption is recorded ([chapter 11](11-the-trace-and-conformance.md)).

### Stop and cancel within a Pump

- **Where they land:** `Stop`, `CancelRun` and `RewindRun` take effect at the latest at the running Pump's next Host crossing, an Operation or property call, or at its end ([chapter 9](09-embedding.md#threads-and-the-input-queue)). The Trace records where each one landed.
- **Nothing to see:** since a cancelled or stopped Segment leaves no trace in Script state, the step where one lands isn't observable to Scripts ([ADR 0006](../docs/adr/0006-limit-faults-roll-back-the-segment.md)).

## Outside parity

- **Yields:** the TS Core may yield to its event loop in the middle of a Pump. The yield is invisible to Scripts and isn't traced ([ADR 0010](../docs/adr/0010-normative-lowering-onto-a-stack-abstract-machine.md)).
- **Early landing:** a native Core may act on `Stop`, `CancelRun` or `RewindRun` sooner than the next Host crossing, between instructions. The Trace records where it landed, so a replay follows it.
