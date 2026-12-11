# Common idioms

> Short answers to "how do I…" while writing a Script. Each one shows the shortest way the language already offers, with a link to the rule in [the spec](../spec/). Read [the tour](tour.md) first for the language as a whole.

Each example is a set of statements from a Handler body, unless it has its own `on start args` Handler, when it is a whole Script. A `-->` comment shows what the line before it says. A test runs every example on this page through `bun run northtalk`.

## Read a key that may be missing

Use `the optional k of x`, and `otherwise` for a default. An optional read gives Nothing for a missing key, or when `x` is itself Nothing, so there's no need to test `is not nothing` first. An ordinary read of a key on Nothing raises `wrong kind`.

```talk
put {name: "Ann"} into customer
say the optional city of customer otherwise "unknown"
--> unknown
say the optional city of the optional address of customer otherwise "unknown"
--> unknown
```

An optional read works the same on a Host Object, such as an entity whose components are properties: `the optional lockable of actor otherwise "none"` gives `"none"` when its Object Kind doesn't define `lockable`. So one spelling reads a key whether the Host models a thing as a map or as an object.

`otherwise` replaces only Nothing. False, `0` and `""` are kept. See [Nothing defaults](../spec/04-expressions-and-statements.md#nothing-defaults) and [optional key reads](../spec/04-expressions-and-statements.md#optional-key-reads).

## Reach into decoded JSON

Use a Path: `x at /a/2/b` reads through maps and lists in one step, counting list items from 1. A missing key or item, or Nothing on the way, gives Nothing, so `otherwise` supplies a default. A `${e}` hole puts a computed key or position in the Path.

```talk
put {reviews: [{by: "Ann"}, {by: "Bo"}]} into product
say (product at /reviews/2/by)
--> Bo
put 3 into i
say (product at /reviews/${i}/by otherwise "anon")
--> anon
put "Cy" into product at /reviews/1/by
say (product at /reviews/1/by)
--> Cy
```

Writing through a Path makes no parents: a missing step before the last raises `wrong kind`. See [Paths](../spec/04-expressions-and-statements.md#paths) and [writing through a Path](../spec/04-expressions-and-statements.md#writing-through-a-path).

## Write a computed key

To write to a key held in a variable, put the key expression in parentheses: `put v into the (k) of m`. Missing keys are added, so the map needs no `withPath`.

```talk
put {} into scores
put "red" into team
put 3 into the (team) of scores
add 2 to the (team) of scores
say scores
--> {red: 5}
```

See [keys and properties](../spec/04-expressions-and-statements.md#keys-and-properties) and [writing keys](../spec/04-expressions-and-statements.md#writing-keys).

## Fill a template

`replace p in c with e` runs `e` once per match, with the pattern's Captures bound. A template fill is one statement.

```talk
put {name: "Ann", place: "the docks"} into fields
put "Meet {name} at {place}." into note
replace <"{", slot: letters, "}"> in note with the (slot) of fields
say note
--> Meet Ann at the docks.
```

As an expression, `replace` gives the new text and leaves the original as it was. See [`replace`](../spec/04-expressions-and-statements.md#replace).

## Take the rest of a text

Negative indexes count from the end, so `-1` is the last chunk and `2..-1` is everything after the first. This works for every chunk kind.

```talk
say characters 2..-1 of "hello"
--> ello
say items 2..-1 of [10, 20, 30]
--> [20, 30]
say words -2..-1 of "one two three"
--> two three
```

Don't guard a range against running past the end. A range is clipped to the chunks there are, and a range whose start comes after its end gives empty text or an empty list.

```talk
put "hi" into t
say characters 3..-1 of t is empty
--> true
say characters 2..10 of t
--> i
```

There is no open-ended `2..` form. `2..-1` already says it, and every Core runs it ([#2090](https://github.com/odogono/odgn-talk/issues/2090)). See [reading chunks](../spec/04-expressions-and-statements.md#reading).

## Count with a range

There is no HyperTalk `repeat with i from 1 to n`. Count over a range with `repeat for each`. Both ends are included.

```talk
put ["a", "b", "c"] into parts
repeat for each i in 2..the length of parts
  say i & ": " & item i of parts
end repeat
--> 2: b
--> 3: c
```

`repeat with i …` is the syntax error `repeat with`, reported at `with` ([#2097](https://github.com/odogono/odgn-talk/issues/2097)). See [`repeat`](../spec/04-expressions-and-statements.md#repeat).

## Keep an answer

A later `ask` overwrites `it`. To keep an answer, name a Result Target with `into`. The answer goes into that name as well as into `it`.

```talk
ask clock for now into started
ask locale to compare "b", "a"
say started is not nothing
--> true
say it
--> 1
```

Result Targets also follow Command Calls, call statements and `send … and wait`. See [Result Targets](../spec/04-expressions-and-statements.md#result-targets).

## Skip or replace a failing item in a Standard Library loop

`map`, `filter`, `reduce` and the other Standard Library loops offer `skip`, `useValue(value)` and `stop` for a failing step. A `catch … before unwind` chooses one, and the loop carries on with the items it has.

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

Each export's offers are listed in [the Standard Library tables](../spec/07-libraries-and-the-standard-library.md#canonical-recovery-offers). See [Recovery Offers](../spec/04-expressions-and-statements.md#recovery-offers).

## Let a caller choose how your function recovers

Declare `offer` blocks after a `try`'s body. A caller's `catch … before unwind` chooses one, and the action runs in your function, with its locals intact. Use the canonical names `skip`, `useValue(value)`, `stop` and `retry`, so one caller's policy works across Libraries. A function may declare an offer of its own when none of them fits ([canonical Recovery Offers](../spec/07-libraries-and-the-standard-library.md#canonical-recovery-offers)).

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

The caller doesn't pass a policy in, and the function doesn't know which one was chosen. A fallback value is the caller choosing `useValue(…)`. See [Recovery Offers](../spec/04-expressions-and-statements.md#recovery-offers).

## Back off and try again, with the caller holding the budget

Choosing an offer can't suspend, but the chosen action can, where its Handler already may. So the Handler that does the work owns how to try again, here by waiting longer each time, and its caller owns how many times. Call a Handler that suspends with `and wait`; its offers still reach the caller's catch.

```talk
script variable calls = 0

-- Stands in for `ask http to get url and wait`: it fails twice, then answers.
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

The action doesn't resume the failed call: it finishes, and the loop calls again. Once the Guard rejects, the ordinary `catch e` gives up. See [action boundaries](../spec/04-expressions-and-statements.md#recovery-offers).

The [contact import Example Host](../impl/ts/examples/imports/README.md) does this for real: a Library offers `retry`, `skip`, `useValue` and `stop` around a suspending `save`, and the Script that holds the policy is three calls above `saveRow`, whose `retry` waits.

## Choose between a Recovery Offer, a policy callback and a result list

- **A Recovery Offer** suits a function whose callers want different policies and shouldn't have to pass one through every call between them, such as a Library loop or a fetch several layers down.
- **A policy callback**, a Function Value passed in, suits a policy the caller must supply on every call, or one that needs to see more than the Error.
- **Returning `{values: …, errors: …}`** suits a caller that wants every failure at once, to report or retry later, rather than deciding one at a time.

The spec shows [the same parser written with a callback](../spec/04-expressions-and-statements.md#recovery-offers).
