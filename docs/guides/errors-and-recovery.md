# Errors and Recovery Offers

> This is an informative guide to error handling in NorthTalk: throwing and catching Errors, `finally`, `on error`, Limit Faults vs. Errors, and Recovery Offers (`offer`, `catch … before unwind`, `choose offer`, canonical Standard Library offers and debugger Recovery Pauses). The rules are in [the spec](../../spec/06-errors-and-limits.md) and [chapter 4](../../spec/04-expressions-and-statements.md#recovery-offers), and where the two disagree, the spec wins. Capitalised terms are defined in the [glossary](../../GLOSSARY.md). Each `talk` block with `-->` lines is run through `bun run northtalk` in CI; blocks without `-->` show Scripts that rely on Host-supplied Grants or peer Scripts.

NorthTalk separates ordinary **Errors** (expected failures your Script can catch or recover from) from **Limit Faults** (running out of Fuel, memory or depth, which a Script can never catch).

## Errors are plain maps

Every Error is a plain map carrying at least a text `code`. You raise one with `throw` — either a full map or a bare text shorthand (`throw "bad amount"` is short for `throw {code: "bad amount"}`) — and catch it by Destructuring with optional `where` Guards:

```talk
script variable balance = 100 GBP

on withdraw amount
  if amount <= 0 GBP then throw "bad amount"
  if amount > balance then
    throw {code: "insufficient funds", balance, wanted: amount}
  end if
  subtract amount from balance
end withdraw

on start args
  try
    withdraw 150 GBP
  catch {code: "insufficient funds", balance: left, wanted: w}
    say "need " & w & ", have " & left
    --> need 150 GBP, have 100 GBP
  catch "bad amount"
    say "amount must be positive"
  catch e
    throw e
  finally
    say "checked balance: " & balance
    --> checked balance: 100 GBP
  end try
end start
```

- `catch` clauses are tried top to bottom, just like Handler Clauses and `match` branches.
- A `finally` block runs whether the `try` succeeds, returns or throws. It cannot contain Suspension Points. A Handler can also end in `finally`, which wraps its entire body.
- Rethrowing `e` preserves where the Error originally came from (`at`).

## Uncaught Errors and Limit Faults

If no `catch` accepts an Error:

1. The Run ends as `errored`, and the Core delivers an `error` message to the Script so an `on error` Handler can log or react (`on error "timeout"` matches a single code; `on error e, during msg` sees the triggering message too).
2. If the Run was started by `send … and wait`, the caller receives `{code: "send failed", reason: …}`.
3. Ordinary Errors do **not** roll back changes already made to Script Variables in the current Segment (though an open Capability Scope such as a SQLite `begin` savepoint is abandoned automatically).

A **Limit Fault** (exhausting Fuel, allocation, persistent state or call depth) is **never** an Error: no `catch` or `finally` runs, and the entire current Segment is rolled back as if its writes since the last `wait` never happened.

## Recovery Offers: deciding before unwinding

Ordinary `try`/`catch` always unwinds the stack before the caller runs, discarding whatever work the callee had already accumulated (such as 99 parsed rows out of 100).

A **Recovery Offer** flips that order. The inner function declares named `offer` blocks on its `try`. When an Error is raised, the Core runs **two-phase search**: it searches outward for a `catch … before unwind` (**Recovery Catch**) while keeping the inner frames alive. If the Recovery Catch executes `choose offer …`, control transfers straight into the inner function's chosen `offer` block with its locals intact — no frames above it are lost.

### Using canonical offers in Standard Library loops

Nine Standard Library exports already declare Recovery Offers: `list.map`, `list.filter`, `list.reduce`, `list.group`, `list.partition` and `map.mapValues` offer `skip`, `useValue(value)` and `stop`; `json.encodeJson` offers `skip` and `useValue(value)`; `json.applyPatch` offers `skip` and `stop`; and `text.format` offers `useValue(value)` and `keepPlaceholder`:

```talk
use map from list

on start args
  try
    put map(["5", "bad", "7"], given s: s as number) into kept
  catch {code: "can't convert"} before unwind
    choose offer skip
  end try
  say kept
  --> [5, 7]

  try
    put map(["5", "bad", "7"], given s: s as number) into zeroed
  catch {code: "can't convert"} before unwind
    choose offer useValue(0)
  end try
  say zeroed
  --> [5, 0, 7]
end start
```

### Declaring offers in your own function

Declare `offer` blocks after a `try`'s body. Stick to the canonical names — `skip`, `useValue(value)`, `stop` and `retry` — whenever they fit, so one caller's policy works across Libraries:

```talk
function parseRows lines
  put [] into rows
  repeat for each line in lines
    try
      put line as number after rows
    offer skip
      next repeat
    offer useValue value
      put value after rows
    offer stop
      exit repeat
    end try
  end repeat
  return rows
end parseRows

on start args
  try
    put parseRows(["5", "bad", "7"]) into parsed
  catch {code: "can't convert"} before unwind
    choose offer stop
  end try
  say parsed
  --> [5]
end start
```

The caller never threads a policy parameter down through intermediate functions, and `parseRows` never needs to know which policy its caller picked.

### Waiting back-off with the caller holding the budget

A Recovery Catch (`catch … before unwind`) cannot suspend — choosing a policy is instantaneous. The chosen `offer` action, however, **can** suspend whenever its enclosing Handler may suspend. That lets a low-level Handler own *how* to retry (for instance, exponential back-off with `wait`) while a high-level caller owns *how many times* to allow it:

```talk
script variable calls = 0

-- Stands in for `ask http to get url and wait`: fails twice, then answers.
on fetchOnce url
  add 1 to calls
  if calls < 3 then put "down" as number into failed
  return "page from " & url
end fetchOnce

on fetchWithBackoff url
  put 10 ms into delay
  repeat forever
    try
      fetchOnce url
      return it
    offer retry
      wait delay
      put delay * 2 into delay
    end try
  end repeat
end fetchWithBackoff

on start args
  put 0 into retries
  try
    fetchWithBackoff "example.org" and wait
    say it
    --> page from example.org
  catch e before unwind where retries < 5
    add 1 to retries
    choose offer retry
  catch e
    say "gave up after " & retries & " retries"
  end try
  say retries
  --> 2
end start
```

Notice the action does **not** resume the failed expression: it finishes its `try`, and the enclosing `repeat forever` calls `fetchOnce` again. Once `retries < 5` becomes false, the Recovery Catch declines and the ordinary `catch e` unwinds and handles giving up.

For a full multi-layer Host built around this pattern, see the [contact import Example Host](../../impl/ts/examples/imports/README.md).

### Inspecting active offers

Inside a Recovery Catch (or its `where` Guard), two Built-ins inspect the offers currently active on the failure chain:

- `offerAvailable(name)` or `offerAvailable(name, arity)` tests whether the nearest active offer of that name exists (and accepts exactly `arity` arguments).
- `availableOffers()` returns a list of `{name, arity}` maps, innermost first, deduplicated by nearest winning name.

```talk
use map from list

on start args
  try
    put map(["1", "oops", "3"], given s: s as number) into out
  catch e before unwind where offerAvailable("useValue", 1)
    say availableOffers()
    --> [{name: "skip", arity: 0}, {name: "useValue", arity: 1}, {name: "stop", arity: 0}]
    choose offer useValue(-1)
  end try
  say out
  --> [1, -1, 3]
end start
```

### Key rules and boundaries

- **Nearest offer wins:** `choose offer name(…)` selects the innermost active offer of that name and checks exact arity without falling back to an outer offer of the same name. Because Standard Library loops offer `skip`, `useValue` and `stop`, an outer `try` declaring those same names will be shadowed while inside the stdlib call.
- **Declining:** if a Recovery Catch finishes without executing `choose offer`, it declines and search continues outward to the next catch.
- **No suspension in policy selection:** a Recovery Catch cannot `wait`; if a recovery needs to wait, put the `wait` in the `offer` action body.
- **Debugger Recovery Pause:** in `northtalk debug` (`:recovery on`) and Folio, when an Error is about to end a Run while Recovery Offers are still eligible, the debugger can pause before unwinding so a person can `:choose` an offer interactively or `:unwind` (ADR 0196).

## Choosing between Recovery Offers, callbacks and result lists

- **Use a Recovery Offer** when callers want different recovery policies without threading a policy parameter through every intermediate call (a Library loop, or an I/O step several layers down).
- **Use a policy callback** (a Function Value passed in) when the caller must always supply a policy on every call, or needs more context than the Error map carries.
- **Return `{values: …, errors: …}`** when the caller wants every failure collected at once to report or retry later, rather than deciding one failure at a time.

## Further reading

- [Errors and limits](../../spec/06-errors-and-limits.md), [Recovery Offers](../../spec/04-expressions-and-statements.md#recovery-offers), [Canonical Recovery Offers](../../spec/07-libraries-and-the-standard-library.md#canonical-recovery-offers) and [Offer availability](../../spec/07-libraries-and-the-standard-library.md#offer-availability).
- [ADR 0017](../adr/0017-errors-are-plain-maps-raised-with-throw-and-caught-by-destructuring.md), [ADR 0060](../adr/0060-errors-may-transfer-to-named-recovery-offers-chosen-before-unwinding.md), [ADR 0194](../adr/0194-standard-library-loops-adopt-canonical-recovery-offers.md), [ADR 0195](../adr/0195-recovery-offer-introspection-checks-arity-and-lists-active-offers.md) and [ADR 0196](../adr/0196-the-debugger-may-choose-a-recovery-offer-at-an-uncaught-error.md).
- [Contact import Example Host](../../impl/ts/examples/imports/README.md) for a complete end-to-end Recovery Offer Host.
