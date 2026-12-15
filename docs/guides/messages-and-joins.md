# Messages, waiting and Joins

> This is an informative guide to NorthTalk's concurrency model: actors, messages, Suspension Points, Queueing Policies, Decisions, Joins (`wait for all`, `wait for first of`, `wait for each of`) and Timeout Blocks. The rules are in [the spec](../../spec/05-handlers-messages-and-scheduling.md), and where the two disagree, the spec wins. Capitalised terms are defined in the [glossary](../../GLOSSARY.md). Each `talk` block with `-->` lines is run through `bun run northtalk` in CI; blocks without `-->` show Scripts that rely on Host-supplied Grants or peer Scripts.

Every NorthTalk Script is an actor with its own Script Variables and one first-in, first-out mailbox. Two Runs of the same Script never execute at the same instant, so you never need locks or mutexes. Runs interleave **only** at a **Suspension Point**, and every Suspension Point is visibly marked with the word `wait`.

Between one `wait` and the next — a **Segment** — nothing else in that Script can change its Script Variables.

## Sending messages and waiting for replies

A `send` without `and wait` puts a message in the receiver's mailbox and carries on immediately. Adding `and wait` suspends the caller until the receiver's Handler finishes and returns a reply, landing in `it` (and optionally in a `into name` Result Target):

```talk
on double n
  return n * 2
end double

on start args
  send double with 21 to me into doubled and wait
  say doubled
  --> 42
end start
```

Use a **Command Call** (`double 21`) when calling one of your own Handlers synchronously in the same Run, and `send … to me and wait` when you want a separate Run (for example inside a Join or a Timeout Block, or to isolate errors).

If the receiver's Handler ends with an uncaught error or is stopped, `send … and wait` raises `{code: "send failed", reason: …}` at the sender. A full local mailbox raises `mailbox full` directly at the `send` (even without `and wait`); Remote Sends report a full mailbox as a `send failed` reason.

## Queueing Policies

Because a Script can start a new Run while an earlier Run is paused at a `wait`, a Handler may receive a second message before its first Run finishes. A **Queueing Policy** on the Handler head controls what happens:

```talk
on tick                             -- default (concurrent): Runs overlap at `wait`
  wait 100 ms
end tick

on save doc, queued                 -- one at a time, in arrival order
  ask storage to save doc and wait
end save

on keypress k, dropping             -- ignore arrivals while a Run is active
  wait 50 ms
end keypress

on search term, replacing           -- cancel the earlier Run and start this one
  ask index to query term and wait
  showResults it
end search
```

Pick `queued` when order and serialisation matter (saving a document), `dropping` for debouncing/cooldowns (ignoring clicks during an animation), and `replacing` when only the latest request matters (live search).

## Waiting for messages

A Run can pause to wait for a future message arriving at its own Script — either one message on a single line, or whichever arrives first in a `wait for` block:

```talk
on confirm
  wait from okButton for click or 30 s
  if it is nothing then say "timed out"

  wait for pressed key or 10 s where key = "Y"
end confirm

on awaitPayment order
  put the id of order into orderId
  send pay with order to payments
  wait for
    when from payments: paid {order: o} where o = orderId then
      ship order
    when failed {order: o, reason: r} where o = orderId then
      send refused with r to customer
    after 2 min then
      cancel order
  end wait
end awaitPayment
```

- `wait from sender for event` and `when from sender: event` accept only messages sent by that sender.
- A one-line `wait for … or <duration>` sets `it` to `nothing` on timeout (it does not raise). Inside a Timeout Block whose outer deadline expires first, the Timeout Block raises `timeout` instead.

## Joins: running several calls at once

A **Join** starts several suspending calls (`ask … and wait` or `send … and wait`) from one Run and suspends **once**, at its closing `end`. Every `… and wait` reached in the Join's body is a **Join Member** — including members inside `repeat`, `if` or `match`.

NorthTalk has three Join modes:

| Mode | Resumes when | `it` receives | On member failure | Zero started members |
| --- | --- | --- | --- | --- |
| `wait for all` | Every member succeeds | List of answers in start order | Fails fast: raises first failure (with `index`), abandons pending members | `it` becomes `[]` |
| `wait for first of` | First member **succeeds** | The winning answer | Ignores failures while others run; raises earliest-started failure only if **all** fail | Raises `"no winner"` |
| `wait for each of` | Every member finishes | List of `{ok: true, value}` or `{ok: false, error}` in start order | Never fails fast; records each error (with `index`) in its outcome map | `it` becomes `[]` |

### `wait for all` — gather every result

Use `wait for all` when you need every answer and any failure should abort the rest:

```talk
on fetchMetric name
  wait 5 ms
  return name & ":ok"
end fetchMetric

on start args
  wait for all
    repeat for each m in ["cpu", "mem", "disk"]
      send fetchMetric with m to me and wait
    end repeat
  end wait
  say it
  --> ["cpu:ok", "mem:ok", "disk:ok"]
end start
```

### `wait for first of` — race for the first success

Use `wait for first of` to race a primary service against a mirror or fallback. Unlike a "first to finish" race, an early failure does **not** kill a slower healthy sibling — `first of` waits for the first member to **succeed**, then abandons every remaining pending member in start order:

```talk
on slowPrimary
  wait 20 ms
  return "from primary"
end slowPrimary

on fastBackup
  wait 5 ms
  return "from backup"
end fastBackup

on start args
  wait for first of
    send slowPrimary to me and wait
    send fastBackup to me and wait
  end wait
  say it
  --> from backup
end start
```

With a Host Capability, if `primary` fails immediately (for example with a timeout or network error) while `mirror` is still in flight, `wait for first of` keeps waiting for `mirror`. When all members fail, `wait for first of` raises the **earliest-started** member's error (with `index` set to its 1-based start position), so ordinary `catch` clauses work directly without an aggregate error wrapper. If a dynamic loop starts zero members, it raises `{code: "no winner"}` at `end`.

### `wait for each of` — settle every member

Use `wait for each of` when you want partial results from a fan-out without one failure cancelling the others:

```talk
on checkService name
  wait 5 ms
  return name & " healthy"
end checkService

on start args
  wait for each of
    send checkService with "auth" to me and wait
    send checkService with "search" to me and wait
  end wait
  repeat for each outcome in it
    if the ok of outcome then
      say "OK: " & (the value of outcome)
    end if
  end repeat
  --> OK: auth healthy
  --> OK: search healthy
end start
```

When a member fails (such as a Capability call raising a declared error or timing out), `wait for each of` settles that slot as `{ok: false, error: err}` with `err`'s `index` set to its 1-based start position, without cancelling the other members:

```talk
on pollEndpoints urls
  wait for each of
    repeat for each u in urls
      ask http to fetch u and wait
    end repeat
  end wait
  repeat for each outcome in it
    if the ok of outcome then
      tell log to write "ok: " & (the status of the value of outcome)
    else
      put the error of outcome into err
      tell log to write "failed #" & (the index of err) & ": " & (the code of err)
    end if
  end repeat
end pollEndpoints
```

### Member Result Targets (`into name`)

For a fixed set of calls, each Join Member can name its own `into name` Result Target instead of indexing into `it`:

```talk
on loadProfile
  return {name: "Ann"}
end loadProfile

on loadPrefs
  return {theme: "dark"}
end loadPrefs

on start args
  wait for all
    send loadProfile to me into profile and wait
    send loadPrefs to me into prefs and wait
  end wait
  say (the name of profile) & " (" & (the theme of prefs) & ")"
  --> Ann (dark)
end start
```

Result Target rules by mode:

- In `wait for all`, every reached member writes its answer to its target in start order (and `it` still holds the full list).
- In `wait for first of`, **only the winning member** writes its target; losing members write nothing.
- In `wait for each of`, every reached member writes its `{ok: true, value}` or `{ok: false, error}` outcome map to its target.
- If the Join raises (fail-fast, all-failed, `"no winner"`, timeout or abandonment), **none** of the member targets are written.

### Rules and pitfalls inside a Join body

Because a Join suspends **only** at its closing `end`, the loader rejects:

- `wait`, `wait for` or a nested Join inside the body.
- Local suspending calls (`myHandler and wait`, `fn(x) and wait`) — use `send myHandler to me and wait` instead.
- A `try` around an individual member — put `try` around the whole Join (or use `wait for each of` if members may fail independently).
- `return`, `veto`, `pass`, or `exit repeat` / `next repeat` targeting a loop outside the Join.

An abandoned Capability call delivers a cancellation signal (`AbortSignal` in TS, `context.Context` in Go) so the Host can cancel its I/O; an abandoned `send` lets the receiving Script finish and drops its reply.

## Timeout Blocks

A **Timeout Block** (`with timeout of <duration> … end timeout`) puts one shared wall-clock deadline across every Suspension Point written inside it — `wait`, `wait for`, `send … and wait`, `ask … and wait` and Joins:

```talk
on slowWork
  wait 500 ms
  return "done"
end slowWork

on start args
  try
    with timeout of 20 ms
      send slowWork to me and wait
    end timeout
  catch {code: "timeout", deadline: true}
    say "deadline expired"
    --> deadline expired
  end try
end start
```

Key properties of Timeout Blocks:

- The deadline is computed **once** on entry and shared across all waits written in the block — it is a total budget, not a per-wait reset.
- When it expires, pending waits or Join Members are abandoned in start order and `{code: "timeout", deadline: true}` is raised (with no `index`, distinguishing it from a single Join Member's own timeout).
- It bounds only Suspension Points written directly in the block, not CPU work (which Fuel bounds) and not waits inside called local Handlers — use `send … to me and wait` to bound a helper Handler's waits.

## Decisions (`on …, deciding`)

When the Host asks Scripts *"may this happen?"*, a Handler marked `, deciding` answers with a Verdict:

- `veto "reason"` refuses the action and ends the Run immediately.
- Reaching the first `wait` — or returning normally — seals the Verdict as **allowed**.
- Every `veto` and `pass` must therefore come before any `wait` (checked at load time).

```talk
script variable paused = false

on beforeMove move, deciding
  if paused then veto "The game is paused."
  if the distance of move > 10 m then veto "Too far."
  pass beforeMove                   -- let parent objects decide too
end beforeMove
```

## Further reading

- [Handlers, messages and scheduling](../../spec/05-handlers-messages-and-scheduling.md), including [Joins](../../spec/05-handlers-messages-and-scheduling.md#joins), [Timeout Blocks](../../spec/05-handlers-messages-and-scheduling.md#timeout-blocks), [Queueing Policies](../../spec/05-handlers-messages-and-scheduling.md#queueing-policies) and [Decisions](../../spec/05-handlers-messages-and-scheduling.md#decisions).
- [ADR 0004](../adr/0004-scripts-are-actors.md) (actors), [ADR 0026](../adr/0026-a-join-starts-several-calls-from-one-run-and-suspends-once.md) (Joins), [ADR 0199](../adr/0199-joins-support-racing-with-first-and-settling-with-each.md) (`first of` and `each of`) and [ADR 0073](../adr/0073-a-timeout-block-sets-one-deadline-for-the-waits-written-inside-it.md) (Timeout Blocks).
- [How NorthTalk runs](../concepts.md) for how Pumps, Script Groups and Fuel Slices drive Runs.
