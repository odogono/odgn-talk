# Learn NorthTalk in Y minutes

> This tour is an informative introduction to NorthTalk. The TS and Zig Cores run Scripts today, and Go and Elixir Hosts embed the Zig Core; see the [TS](../impl/ts/README.md), [Zig](../impl/zig/README.md), [Go](../impl/go/README.md) and [Elixir](../impl/elixir/README.md) guides for current support and limitations. The rules are in [the spec](../spec/), and where the two disagree, the spec wins. Section headings name the [ADRs](adr/) behind them. Capitalised terms (Script, Handler, Run, …) are defined in the glossary, [`GLOSSARY.md`](../GLOSSARY.md). [How NorthTalk runs](concepts.md) explains how they fit together. Anything still undecided is left out. For short task-first answers while you write, see [Common idioms](idioms.md); for deeper topic guides, see [Further reading](#further-reading) below.

NorthTalk is a HyperTalk-descended scripting language for untrusted end-user Scripts, run in a sandbox inside Go, Bun, Node and Elixir servers and browsers. It reads like English (`put word 2 of line 3 of report into w`). Values are strict, with one exact decimal number type. Each Script is an actor with its own mailbox, and every effect goes through a Capability the Host grants.

Script files end in `.talk`. Try the interactive [Workshop](https://northtalk.org/learn/), explore [Folio](https://northtalk.org/folio/), or run `bun run repl` from this repository after `bun install`. `bun run northtalk app.talk` runs a whole Script file: it grants the Standard Capabilities, sends the Script `start` with the command-line arguments, and exits when nothing is left to happen (section 16 has a small server).

The examples below are independent teaching snippets, not one loadable Script. Names such as `approvals`, `storage` and `door` stand for Scripts, Grants or Host Objects supplied by an embedding application; they are not all available in the default REPL.

```talk
-- Comments start with two dashes and run to the end of the line.
-- There are no block comments.

-- A Script is a unit of source code, written by an end user, that a Host
-- (the application embedding the language) loads and runs. It is made of
-- top-level declarations: Script Variables, Constants, Named Shapes, Imports,
-- functions and Handlers (`on name … end name` blocks that run when a message
-- arrives).
-- Every block also accepts a bare `end`, with the same meaning. This tour
-- uses explicit endings.
-- Statements live inside Handlers, so every section below wraps its
-- examples in one.

-- 1. Values (ADR 0001, 0002, 0003, 0011, 0029, 0053, 0184, 0189) --------------------

on valuesTour
  -- One number type: an exact 34-digit decimal. No floats, NaN or Infinity.
  put 0.1 + 0.2 into x              -- 0.3, exactly
  put 2.50 * 3 into y               -- 7.50: trailing zeros are kept...
  if y = 7.5 then say "equal"       -- ...but `=` compares by value

  -- `1 / 0` is an error, not Infinity. (`say` writes to the Host's console.)
  -- Ordinary text is double-quoted, on one line. It is a sequence of Characters,
  -- each one character as a reader sees it, and compares exactly.
  put "naïve" into word1            -- 5 Characters
  -- There are no escapes: "C:\new" is exactly what it shows. Line breaks,
  -- tabs and quotes come from the Built-in Constants `newline`, `tab`, `quote`.
  put "say " & quote & "hi" & quote & newline into shout

  -- Backticks interpolate expressions now, and accept escapes such as \n.
  put `Hello ${2 + 3}!` into greeting            -- "Hello 5!"
  put `
    Keep your reply under ${80} words.
    Reply as JSON.
    ` into prompt
  -- Raw fences preserve placeholders, quotes and backslashes literally:
  put """
    Dear ${name},
    Thanks for ordering ${qty} items.
    """ into template
  -- An immediate newline selects closing-margin indentation; an inline
  -- start preserves whitespace. Ordinary double quotes have no escapes.

  -- Booleans are `true` and `false`. Conditions must be booleans:
  -- `if 0 then …` and `if "yes" then …` are errors.
  -- Nothing is the one value meaning "no value here". It is not empty text,
  -- an empty list or an empty map.
  put nothing into nickname
  if nickname is nothing then say "no nickname"
  if "" is empty then say "empty, but still text"
  -- `otherwise` replaces Nothing, and only Nothing: false, 0 and "" stay.
  put nickname otherwise "friend" into callMe                -- "friend"

  -- Lists and maps.
  put ["apples", "pears", "figs"] into fruit
  put {name: "Ann", age: 34} into person
  put item 2 of fruit into p        -- "pears": lists count from 1
  put the name of person into n     -- "Ann"
  put person's age into a           -- 34, the same thing written with 's
  put the "full name" of person into fn   -- a quoted key can be any text
  put [...fruit, "plums"] into more -- spread builds a new list
  put {...person, age: 35} into older -- and a new map: later keys win
  put {n, fruit} into picked        -- shorthand for {n: n, fruit: fruit}
  put the email of person into email -- a missing key gives Nothing...
  -- ...but reading a key of Nothing is an error. `optional` reads give
  -- Nothing instead, and each step that may be missing says so:
  put the optional city of the address of person otherwise "unknown" into city

  -- A Path names a place deep inside nested data (ADR 0184). It is a value
  -- of its own kind, written like a JSON Pointer but counting from 1:
  put {reviews: [{by: "Ann"}, {by: "Bo"}], stock: 4} into product
  put product at /reviews/2/by into who          -- "Bo"
  -- A missing step gives Nothing, never an error, so `otherwise` gives a default:
  put product at /reviews/9/by otherwise "anon" into who2
  put 2 into i
  put /reviews/${i}/by into spot        -- `${e}` is one segment, as in text
  put product at spot into who3         -- "Bo": a Path in a variable works too
  put spot as list into steps           -- ["reviews", 2, "by"]; `as path` goes back
  put "Cy" into product at /reviews/1/by -- writing through a Path is a Container
  add 1 to product at /stock            -- 5
  match product
    when /reviews/1/by is name then say name   -- a Path Pattern: "Cy"
  end match

  -- Value Semantics: changing a value through one name is never visible
  -- through another. Only Host Objects (opaque handles to things the Host
  -- owns) have identity.
  put fruit into basket
  put "kiwis" into item 1 of basket

  -- `fruit` still starts with "apples".
end valuesTour

-- 2. Containers (ADR 0001, 0019, 0020, 0079) ----------------------------------------

-- A Script Variable is shared by all of this Script's Handlers and kept for
-- as long as the Host keeps the Script loaded. `=` means "starts as" here, and
-- in declarations; function defaults also use `=`. In expressions it is a test.
script variable visits = 0

-- A Constant is fixed when the Script loads and can never be put into. Its
-- value may use only literals, other Constants and Built-ins (the functions
-- that are always there, without an Import).
constant welcome = "Hello"

-- A Container is somewhere a value can be put: a variable, or a chunk or
-- key rooted in one. Putting into it rebinds that variable.
on containersTour person
  put 3 into count                  -- a local, made on first use
  put "tea" into drink
  put " please" after drink         -- "tea please"
  put "A cup of " before drink      -- "A cup of tea please"
  put 35 into the age of person     -- a key path is a Container too
  -- Built-in properties are read-only; quote a map key with the same name.
  put 10 into the "length" of person
  delete the age of person         -- removes a key; delete also removes chunks
  let total be 10                   -- `let` binds by Destructuring (matching
                                    -- a value's shape and naming its parts)...
  let [a, b, ...rest] be [10, 20, 30, 40]   -- ...a = 10, rest = [30, 40]

  -- A `let` whose shape doesn't match raises a `no match` Error.
  add 5 to total                    -- 15
  subtract 2 from count             -- 1
  multiply total by 3               -- 45
  divide total by 9                 -- 5
  add 1 to visits                   -- Script Variables work the same way
  put [1, 2] into xs
  put [3, 4] into ys
  put ys after xs                   -- [1, 2, [3, 4]]: a list is one value
  put ...ys after xs                -- [1, 2, [3, 4], 3, 4]: `...` splices
end containersTour

-- 3. Operators and conversion (ADR 0003, 0019, 0197) --------------------------

on operatorsTour row
  put "Total: " & 42 into label     -- `&` joins text, showing any value as text
  put "007" into code

  -- `"007" + 1` is an error: values never change kind by themselves.
  put code as number + 1 into n     -- 8: convert explicitly with `as`

  -- `"lots" as number` raises {code: "can't convert", to: "number", …}.
  put 7 mod 3 into r                -- 1
  put 2 ^ 10 into big               -- 1024
  put -2 ^ 2 into negSq             -- -4: unary `-` binds looser than `^`; `(-2) ^ 2` is 4

  -- `as` binds tighter than every binary operator, and looser than `of`:
  put item 2 of row as number * 2 into doubled

  -- means ((item 2 of row) as number) * 2
  -- `(` with no space after an expression calls it (e.g. `max(…)`, `f(x)(y)`,
  -- `ops's double(21)`). With a space, `(` groups.
  put max(3, 9, 4) into top         -- 9
  say (1 + 2) & "!"                 -- "3!"

  -- A newline ends a statement. A line goes on while a bracket is open, or
  -- after a trailing operator, `&` or comma.
  put [1, 2,
       3] into listed
end operatorsTour

-- 4. Comparison and kinds (ADR 0003, 0011, 0043, 0075, 0198) ------------------------------

on comparisonTour input
  -- Text compares exactly, so case matters unless you say otherwise.
  if "abc" = "ABC" then say "never"
  if "abc" is "ABC" ignoring case then say "same letters"

  -- `=` never errors: values of different kinds are simply unequal.
  if 1 = "1" then say "never"

  -- `1 < "1"`, though, is an error: `<` only orders values that compare.
  if [1, "b"] < [2, "a"] then say "lists order element by element"
  -- `is a` tests the kind a value has now. `can be a` asks if it would convert.
  if input is a number then say "a number already"
  if input can be a number then put input as number into n
  if 3.0 is an integer then say "whole"   -- a test on the value, not a kind
  if "banana" contains "nan" then say "contains"   -- also: begins with, ends with
  if 3 is in [1, 2, 3] then say "found it"
  if 3 is in 1..10 then say "in range"
  if "name" is in {name: "Ann"} then say "has key"  -- `is in` tests map keys too
  if 12 is at least 10 then say "enough"        -- >=, in words
  if "cat" comes before "dog" then say "earlier" -- the same ordering as <
  if "banana" does not contain "z" then say "no z"
  put kindOf(input) into kind        -- e.g. "number", "text", "map"
  -- objectKind(o) names a Host Object's kind; isDisposed(o) tests its lifetime.
end comparisonTour

-- 5. Control flow (ADR 0003, 0019, 0059, 0186, 0198, 0200) --------------------------

on controlTour fruit
  -- One-line `if`. Its `else` must be on the same line.
  if the length of fruit > 3 then say "lots" else say "a few"
  -- `if … then … else …` also works as an expression (`else` is required;
  -- wrap it in parentheses inside another operator):
  put if the length of fruit > 3 then "lots" else "a few" into size
  if fruit is empty then
    say "no fruit"
  else if the length of fruit = 1 then
    say "one fruit"
  else
    say "some fruit"
  end if
  repeat for each f in fruit        -- loops walk a snapshot of the list
    say f
  end repeat
  repeat for each {key, value} in {a: 1, b: 2}   -- maps walk in insertion order
    say key & "=" & value
  end repeat
  repeat for each i in 1..3         -- `..` makes a range
    say i & ": " & item i of fruit
  end repeat
  repeat for each i in 10..1 by -2  -- `by` steps an integer range up or down
    say i                           -- 10, 8, 6, 4, 2
  end repeat
  repeat 3 times
    say "hip hip"
  end repeat
  put 3 into count
  repeat while count > 0
    subtract 1 from count
  end repeat

  -- `repeat until …` is the same, the other way round.
  repeat forever
    add 1 to count
    if count mod 2 = 0 then next repeat   -- skip to the next pass
    if count > 9 then exit repeat         -- leave the loop
  end repeat

  -- Collect a value at the end of every completed pass. Skipped passes
  -- add nothing, and the collecting target is a read-only local in the body.
  repeat for each n in [1, 2, 3, 4] collecting n * n into squares
    if n mod 2 = 0 then next repeat
  end repeat
  -- squares is [1, 9]; an empty loop gives [].

  -- `counting` tracks the 1-based pass count on any `repeat` (read-only inside
  -- the body), before any `collecting`:
  repeat for each n in [10, 20, 30] counting idx collecting [idx, n] into numbered
  end repeat
  -- numbered is [[1, 10], [2, 20], [3, 30]]; `idx` is 3 (0 on an empty loop).

  -- `match` tries each `when` in order: Destructuring, plus an optional Guard.
  match fruit
    when [] then put "none" into shape
    when [one] then put "just " & one into shape
    when [x, y, ...] then put "starts " & x & ", " & y into shape
    else put "something else" into shape
  end match
end controlTour

-- 6. Chunk Expressions (ADR 0011, 0019, 0074, 0188) ---------------------------------

-- A Chunk Expression names part of a text or list by ordinal and kind.
on chunksTour
  put "The quick brown fox" into s
  put word 2 of s into w            -- "quick"
  put character 1 of w into c       -- "q"
  put characters 2..4 of w into mid -- "uic"
  put the last word of s into tail  -- "fox"
  put word -1 of s into tail2       -- "fox": negative counts from the end
  -- Spacing decides `-` after a chunk word: `word -1 of s` indexes, `word - 1` subtracts.
  put the length of s into len      -- 19 Characters
  put the words of s into ws        -- ["The", "quick", "brown", "fox"]
  put the length of the words of s into wordCount   -- 4
  put "a,b,c" into row
  put item 2 of row into b          -- "b": items are comma-separated...
  put item 2 of "a;b;c" delimited by ";" into b2   -- ...unless you say
  put "X" into item 2 of row        -- `row` is now "a,X,c"

  -- `whose` filters chunks. `it` is the chunk being tested.
  put every item of [3, 8, 1, 12] whose it > 5 into big   -- [8, 12]
  put the last word of "a bb ccc dd" whose length = 2 into shortWord -- "dd"
  put the first item of [1, 3] whose it > 5 into missing -- nothing
  -- A leading name such as `length` reads that chunk's key or property.
  -- `every` gives a list, even for text. These selections cannot be written
  -- into; their conditions may call Built-ins, but not Script/Library code.

  -- Chunks of text are text, so arithmetic needs `as number`.
  put word 1 of "12 apples" as number * 2 into dozen2   -- 24

  -- Reading past the end gives "". Writing past the end pads items and
  -- lines, and is an error for characters and words.
end chunksTour

-- 7. Units and Quantities (ADR 0022, 0091, 0166) ------------------------------

-- A numeric literal directly followed by a Unit makes a Quantity.
-- The Unit is part of the value: `5 kg` and `5` are different values.
on unitsTour
  put 5 kg into bag
  put bag + 250 g into heavier      -- the left operand's Unit wins: kg
  put 500 mi / 4 hr into speed      -- 125 mi/hr (a spaced `/` divides)
  put speed as km/hr into metric    -- 201.168 km/hr, exactly
  put 9.81 m/s^2 into gravity       -- Compound Units have no spaces
  put 3 as kg into w                -- `as` gives a plain number a Unit

  -- `5 kg + 3` and `5 kg + 2 m` are errors.
  put 2 m * 3 ft into area          -- 1.8288 m^2, in the left operand's Units
  put 4 yd / 2 ft into ratio        -- 6: no Units left, a plain number
  put 100 EUR * 1.1 USD/EUR into price   -- 110.0 USD: rates are values
  put 9 degF as degC into warmer    -- 5: temperatures are differences

  -- Exact durations: ms, s, min, hr, day, week. Calendar Units: month, year.
  -- Time is kept to the microsecond.
  put 90 min + 1 day into wait1     -- converts into the left Unit: 1530 min

  -- `1 month + 1 day` is an error: a month has no fixed length.

  -- Frequency (Hz, kHz) and pitch intervals (cent, semitone, octave):
  put 440 Hz into concertA
  put 1 octave + 7 semitones into fifthAbove
  -- Musical Units (`bar`, `beat`) are counted on a Host's Transport, so
  -- `wait 4 bars` or `wait 2 beats` ends on a bar or beat line; they never
  -- convert to exact time or to each other.
end unitsTour

-- 8. Handlers and functions (ADR 0004, 0016, 0019, 0020, 0021, 0035, 0055, 0171, 0190, 0191, 0192)

-- A Handler runs when its message reaches the Script. Its Run lasts from
-- that message to its end.
on greet name
  if name is empty then return      -- a bare `return` leaves early
  add 1 to visits
  say welcome & ", " & name & "! Visit number " & visits
end greet
-- Calling it from another Handler is a Command Call: `greet "Ann"`.

-- Handler Clauses: several Handlers for one message, tried top to bottom.
-- Each Destructures the arguments and may add a `where` Guard, a condition
-- the clause needs before it's chosen.
on handle {type: "invoice", amount: a} as inv where a > 1000
  send review with inv to approvals -- `as inv` names the whole argument
end handle

on handle {type: "invoice"} as inv
  file inv                          -- a Command Call to a Handler `file`
end handle

on handle other
  pass handle                       -- hand it on up the Message Path
end handle

-- `is a` after a parameter is a Clause Shape: the clause is skipped unless
-- the argument fits the kind or named Shape, as `where inv is an Invoice`
-- would.
shape Invoice is {type: "invoice", amount: GBP, ...}

on pay inv is an Invoice where the amount of inv > 1000 GBP
  send review with inv to approvals
end pay
-- With no matching clause, dispatch tries a Fallback Handler if present,
-- then climbs the Message Path: the parent objects the Host declares.

on move [x, y], speed where speed > 0 m/s   -- one Destructuring each
  put x & "," & y into position
end move

on order {customer: {name: n}, items: [first, ...rest]}
  say n & " ordered " & (the length of rest + 1) & " things"
end order

-- A Guard may call Built-ins only, never Script or Library code. An Error
-- inside a Guard just skips the clause.
on score {player: p, points: pts} where max(pts) >= 100
  say p & " wins"
end score

-- A function is called `f(x)` and returns a value. It can never suspend.
-- A Parameter Shape (`is a S`) enforces the Shape on entry and raises
-- `wrong kind` on mismatch; constant defaults are checked against it at load.
function tax amount is a number, rate is a number = 0.2
  return amount * rate
end tax

on checkout
  say "Tax is " & tax(100)     -- "Tax is 20.0"
end checkout
-- Trailing function parameters may have defaults fixed at load, using the
-- same expressions as Constants. Handlers and Lambdas do not have defaults.

-- Argument Labels make a Handler's call read like a sentence. `from`, `on`
-- and `to` are reserved for labels; any other non-operator word works too.
on move piece from startSquare to endSquare
  say piece & " from " & startSquare & " to " & endSquare
end move
on labelsTour
  move "knight" from "g1" to "f3"                -- local call; result goes into `it`
  send to board: move "knight" from "g1" to "f3" -- Selector is "move:from:to:"
end labelsTour
-- Labels are part of the message name, not names for optional arguments.
-- Directly in a call's arguments, `at` is always a label (`dock ship at bay`);
-- wrap Path Access in parentheses there (`say (product at spot)`).

-- 9. Messages and waiting (ADR 0004, 0016, 0019, 0026, 0031, 0057, 0064, 0109, 0114, 0190)

-- Every Script is an actor with one FIFO mailbox. It never executes two Runs
-- at the same instant, but a new Run may start while another is suspended.
-- Runs interleave only at Suspension Points, and every one of them is
-- written with the word `wait`. There is no `await`.

on submit order
  send review with order to approvals            -- into its mailbox; go on
  send review with order to approvals and wait   -- suspend until it answers
  if it is "approved" then ship order            -- the answer is in `it`
  -- A Result Target keeps the answer under a name too, before `and wait`.
  -- Command Calls, function call statements and `ask` take one as well.
  send review with order to approvals into verdict and wait
  if verdict is "approved" then ship order
end submit

-- Parentheses compute the message name, including labelled Selectors.
on forward messageName, args
  send (messageName) with ...args to approvals
end forward

-- A Fallback sees ordinary messages for which no named clause matched.
on any message m
  say "No handler accepted " & the name of m
  pass any message                  -- continue up the Message Path
end any message
-- m has name and args keys. Local calls, Decisions,
-- Broadcasts and error messages do not enter a Fallback.

on review order                     -- the receiving side
  if the amount of order > 1000 then return "needs a human"
  return "approved"
end review

-- A Queueing Policy says what happens when a message arrives while an
-- earlier Run of the same clause is still suspended.
on tick                             -- no suffix: the Runs run concurrently
  advance world
end tick
on save doc, queued                 -- one at a time, in order
  ask storage to save doc and wait
end save
on keypress k, dropping             -- ignore arrivals while one is running
  handleKey k
end keypress
on search term, replacing           -- cancel the earlier Run, start this one
  send query with term to index and wait
  showResults it
end search

on blink
  show light
  wait 500 ms                       -- a short pause is a Suspension Point
  hide light
end blink                           -- See this in Folio: https://northtalk.org/folio/lighthouse

on flash
  blink and wait                    -- a call to a Handler that may suspend
end flash                           -- must say so

on awaitPayment order
  put the id of order into orderId
  send pay with order to payments
  wait for                          -- wait for one of several messages
    when from payments: paid {order: o} where o = orderId then
      ship order
    when failed {order: o, reason: r} where o = orderId then
      send refused with r to customer
    after 2 min then
      cancel order
  end wait
end awaitPayment

on confirm
  wait from okButton for click or 30 s
  if it is nothing then say "timed out"   -- `it`: the message, or Nothing
  -- A one-line wait takes a Guard too, after any timeout:
  wait for pressed key or 10 s where key = "Y"
end confirm

-- A Decision is the Host asking "may this happen?". A `, deciding` Handler
-- answers it: `veto` refuses, with a reason, and ends the Run. Reaching the
-- first `wait`, or the end, allows. So every `veto` (and `pass`) must come
-- before any `wait`; the loader checks.
on beforeMove m, deciding
  if the to of m is in ownSquares then veto "Your own piece is there."
  pass beforeMove                   -- let the board decide too
end beforeMove
on beforeMove m, deciding           -- in the board's Script
  if paused then veto "The game is paused."
  ask replay to record m and wait   -- the move is allowed from here on
end beforeMove

-- 10. Libraries (ADR 0020, 0021, 0022, 0023, 0080, 0096, 0099, 0113, 0136, 0168, 0179, 0191, 0201)

-- A Library is shared code the Host supplies, with no state of its own. Its
-- code runs inside the caller's Run. An Import names exactly what it brings in.
-- The Standard Library is seven Libraries written in the language itself:
use pad, split, join, format, trim as tidy from text   -- also: padLeft, repeated, …
use average, filter, map, reduce, sortBy, any, partition from list
use merge, lookup, withPath, withoutPath, hasPath from map
use toHex from bytes
use decodeJson from json
use makeDate, formatDate from date
use celsiusToFahrenheit from units
-- Two definitions with the same name are a load error, never a shadow.

-- A named Shape describes data in words. It is a Constant holding the
-- Shape's data, so a Library may export one and `use` can bring it in.
-- Shapes also accept exact scalar literals and `nothing`:
shape Direction is "ascending" or "descending"
shape Person is {name: text, age: number, email: optional text, note: text or nothing}
shape Roster is list of Person or {people: list of Person, ...}  -- `...`: other keys allowed

on librariesTour body
  put average([18, 21, 24]) into mean              -- 21
  put pad("id", 6) & "|" into cell                 -- "id    |"
  put tidy("  hi  ") into hi                       -- "hi"
  put join(split("a b c", " "), "-") into dashed   -- "a-b-c"
  put merge({a: 1}, {b: 2}) into ab
  put decodeJson(body) into data    -- JSON null becomes Nothing
  put data at /rows/1/id otherwise 0 into firstId       -- a Path, with a default
  put lookup(data, ["rows", 1, "id"], 0) into sameId    -- the same, with a Value Path list
  put withPath(data, ["meta", "seen"], true) into marked   -- a new map; parents must exist
  put withoutPath(marked, ["rows", 1]) into trimmed        -- rows after it move up
  if hasPath(data, ["meta"]) then say "has meta"
  put toHex(<<0x0D, 0x0A>>) into hex
  put celsiusToFahrenheit(20) into f               -- 68
  -- `format` fills a reusable template from a map; backticks interpolate expressions immediately:
  put format("${who} has ${n} items", {who: "Ann", n: 3}) into summary

  -- Civil Dates, built with the `date` Library:
  put makeDate(2026, 9, 27) into launch            -- a Civil Date: no time zone
  put launch + 1 month into nextMonth              -- 27 October 2026
  put "2026-09-27" as civil date into sameDay      -- no date literal: convert text
  put launch as text into iso                      -- "2026-09-27"
  put formatDate(launch, "${day:2}/${month:2}/${year}") into shown  -- a template: "27/09/2026"

  -- Built-ins are always there, without an Import:
  put weekday(launch) into wd       -- 7: Sunday (Monday is 1)
  -- `toCivil(instant, offsetOrRules)` and `toInstant(civil, offsetOrRules)`
  -- also accept Host-supplied Zone Rules for pure named-timezone conversion.
  put round(2.5) into three         -- 3: half away from zero by default
  put round(2.345, 2, "half even") into cents      -- 2.34
  put upper("straße") into shout    -- "STRASSE"
  put sqrt(2) * pi into odd         -- correctly rounded to 34 digits
  put degrees(pi) into halfTurn      -- 180: angles are in radians
  put min(launch, nextMonth) into sooner   -- min and max take any number of values
  put random(6) into roll           -- 1 to 6, from the Host's seed: replayable

  -- `is a` tests data against a named Shape; the Shape Built-ins take it too:
  if data is a Person then say "a person"
  put explain(data, Roster) into problems          -- every mismatch, as a list
  put check(data, Person) into person              -- raises the first mismatch
  if conforms(data, {list: "number"}) then say "numbers"  -- a Shape as data still works
end librariesTour
-- A Library can also `wait for` messages to the Script whose Run calls it.

-- 11. Errors (ADR 0006, 0017, 0060) -------------------------------------------------

-- An Error is a plain map with a text `code`. `catch` clauses Destructure it,
-- with optional Guards, and are tried top to bottom like Handler Clauses.
on addUp csvLine
  put 0 into runningTotal
  repeat for each part in the items of csvLine
    try
      add part as number to runningTotal
    catch {code: "can't convert", value: v}
      tell log to write "skipping " & v
    end try
  end repeat
  return runningTotal
end addUp

script variable balance = 100 GBP

on withdraw amount
  if amount <= 0 GBP then throw "bad amount"   -- short for {code: "bad amount"}
  if amount > balance then
    throw {code: "insufficient funds", balance: balance, wanted: amount}
  end if
  subtract amount from balance
end withdraw

on pay amount
  try
    withdraw amount                 -- its Error unwinds straight into here
  catch {code: "insufficient funds", balance: left}
    say "only " & left & " left"
  catch "bad amount"                -- short for a {code: "bad amount"} head
    say "pay something"
  catch e                           -- catches any Error
    throw e                         -- rethrows, keeping where it came from
  finally
    tell log to write "pay attempted"   -- no Suspension Points in here
  end try
end pay

-- A failed `send … and wait` raises {code: "send failed", reason: …} at the
-- sender. A Handler can end in `finally` too, which wraps its whole body.

-- An uncaught Error ends the Run as errored, and the Core then sends this
-- Script an `error` message. (`on error "timeout"` would catch just one code.)
on error {code: c, message: m}, during msg
  tell log to write "a Run failed: " & c & ": " & m
end error

-- A Limit Fault (running out of Fuel, the measure of work a Run may do, or
-- of memory) is never an Error: no `catch` sees it, and the failing
-- Segment (the Run since its last Suspension Point) is rolled back.

-- 12. Text Patterns (ADR 0007, 0011, 0019, 0187) ------------------------------

-- A Text Pattern is a readable alternative to regular expressions, written
-- in <…>. It is a value, so it can be stored and spliced.
on patternsTour msg
  if "ID-0042" matches <"ID-", 4 digits> then say "an id"   -- the whole text
  if msg contains <3 digits> then say "has a number"        -- anywhere in it
  match msg
    when <"ID-", num: 4 digits as number, " ", name: word> then
      put num + 1 into nextId       -- a Capture `name:` binds what it matched
    when <qty: a number, " x ", sku: word> then
      put qty * 2 into twice        -- a Typed Element converts as it matches
    when contains <"WARN"> then
      tell log to write "warning: " & msg
  end match
  put "Smith, Ann" into names
  replace <last: word, ", ", first: word> in names with first & " " & last

  -- `names` is now "Ann Smith". Every match is replaced; `replace first`
  -- replaces one. The expression form gives back the new text:
  put replace <"-"> in "a-b-c" with "+" into plussed   -- "a+b+c"
  put <4 digits> into yearPat
  put <${yearPat}, "-", 2 digits> into yearMonth       -- ${…} splices
  put <one or more of (letter or digit)> into ident    -- ( … ) groups
  if msg contains <word break, "cat", word break> then say "a cat"   -- anchors
  put offset(<"warn" ignoring case>, msg) into pos     -- where it starts

  -- A Match Search gives a list with one match per hit:
  put every match of <digits> in "a1 b22 c333" into hits
  put the length of hits into hitCount                 -- 3
  -- Each match is a map: {text, range, captures, ranges}.
  put the text of item 2 of hits into middle           -- "22"
  put the range of item 2 of hits into span           -- 5..6

  -- Matching runs in linear time: no backreferences, no lookaround, and
  -- repetition is greedy.
end patternsTour

-- 13. Lambdas and Function Values (ADR 0025, 0197) ----------------------------

-- A Lambda, `given <params>: <expr>`, makes a Function Value: a value you can
-- call, store and pass around.
script variable double = given n: n * 2

function isWindy r
  return the wind of r > 30 km/hr
end isWindy

on lambdasTour readings
  put double(21) into answer                        -- 42
  put filter(readings, isWindy) into windy          -- a function's name is a value
  put map(readings, given {temp: t}: t) into temps  -- params can Destructure
  put reduce(readings, given worst, r: max(worst, the wind of r), 0 km/hr) into peak
  put sortBy(readings, given r: the temp of r) into coolestFirst
  put sortBy(readings, given r: the temp of r, "descending") into warmestFirst
  put sortBy(readings, given r: [the city of r, the temp of r]) into byCity
  if any(readings, isWindy) then say "windy somewhere"
  let [gusty, calm] be partition(readings, isWindy)
  put given k: given x: x * k into multiplier
  put multiplier(3)(14) into fortyTwo
  put {double} into ops
  put ops's double(21) into alsoFortyTwo            -- postfix call on any expression

  -- A Lambda captures the locals it uses by value, and can't change them.
  -- It reads and writes Script Variables live.
  -- The `given … end given` form can suspend. Calling it then says `and wait`.
  put given key
    ask storage to load key and wait
    return the status of it
  end given into statusOf
  statusOf("health") into status and wait   -- the result: in `it` and `status`
end lambdasTour

-- 14. Joins and timeouts (ADR 0026, 0073, 0199) ---------------------------------------

-- A Join starts several requests at once and suspends once, at its closing
-- `end`. Each `… and wait` it reaches is a Join Member.
on compare stations
  wait for all
    repeat for each s in stations
      send allReadings with s to me and wait
    end repeat
  end wait
  put it into perStation            -- one answer per member, in start order
end compare
-- The first member to fail raises its own Error at the closing `end`, with
-- `index` (its start position) added, so `catch {code: "timeout", index: i}`
-- works around the whole Join.

-- `wait for first of` races members: the first to succeed wins (`it`) and the
-- rest are abandoned. If every member fails, the earliest-started Error is
-- raised (or `"no winner"` if none started).
on fetchFast url
  wait for first of
    ask primary to get url and wait
    ask mirror to get url and wait
  end wait
  return it
end fetchFast

-- `wait for each of` waits for every member without failing fast. `it` holds
-- `{ok: true, value}` or `{ok: false, error}` per member in start order.
-- Members may also keep answers in `into name` Result Targets (winner-only
-- in `first of`; outcome maps in `each of`).
on pollAll stations
  wait for each of
    repeat for each s in stations
      send allReadings with s to me and wait
    end repeat
  end wait
  return it
end pollAll

-- A Timeout Block shares one deadline among the waits written inside it.
on timedReview order
  try
    with timeout of 5 s
      send review with order to approvals and wait
      wait for confirmation or 10 s
    end timeout
  catch {code: "timeout", deadline: true}
    say "The whole review took too long"
  end try
end timedReview
-- The deadline also bounds a Join when the whole Join is inside the block.
-- It does not stop CPU work or reach into called Handlers. Suspending local
-- calls are forbidden here; use `send … to me and wait` for a bounded request.

-- 15. Binary Patterns (ADR 0013) ----------------------------------------------

-- A Binary Pattern Destructures Bytes, left to right, in << … >>.
on packet << 0x02, id: uint32, x: int16 little, y: int16 little >>
  send moved with {id: id, x: x, y: y} to lobby
end packet

on frame << len: uint16, body: len bytes, ...rest >>   -- sizes can use
  send framed with body to parser   -- earlier fields; `...rest` keeps the rest
end frame

-- The same brackets build Bytes, with `value as type` fields:
on encodeMove id, x, y
  return << 0x02, id as uint32, x as int16, y as int16 >>
end encodeMove
-- `byte 1 of b` and `bytes 2..5 of b` are chunks. `b as text` decodes UTF-8.

-- 16. Capabilities (ADR 0012, 0019, 0023, 0024, 0047, 0050, 0063, 0094, 0100, 0112, 0115, 0124, 0135, 0138, 0185)

-- Scripts have no ambient I/O. Every effect is an Operation on a Capability
-- the Host has granted, and the loader checks every call against the Grants.
on capabilitiesTour key
  tell log to write "starting"      -- `tell`: fire and forget
  ask clock for now                 -- `ask`: the answer lands in `it`
  put it into started               -- an Instant: a point on the timeline
  ask calendar for today            -- a Civil Date, in the Grant's time zone
  put it into thisDay
  ask storage to load key into saved and wait   -- suspending: says `and wait`
  -- Operations named for what they give (`now`, `today`, `keys`) use `ask … for`;
  -- action verbs (`load`, `get`, `fetch`) use `ask … to`. The loader checks this
  -- Ask Word alongside the mode.
  ask locale to compare "a", "B", {sensitivity: "base"}, "de"
  say "hi"                          -- short for: tell console to write "hi"
  set the state of door to "open"   -- `set` writes a Host Object's property
  -- `set` also writes a path below a property: one Get, then one Set.
  set the isLocked of the lock of door to true
  -- A Host Object may hold a collection of others, read with `element`:
  set the fill of element "lamp" of thisPage to "red"
  put the number of elements of thisPage into n
  -- `the elements of` is a list of them, read once, so loops and `whose` walk it:
  repeat for each thing in the elements of thisPage
    say objectKind(thing)
  end repeat
  put every element of thisPage whose objectKind(it) is "lamp" into lamps
end capabilitiesTour
-- `and wait` must be there exactly when the Operation can suspend. The
-- loader checks both ways, so a wrong guess fails at load, not at run time.
-- `put` into a key of a Host Object still raises: every Host write is a `set`.

-- A tell block groups Operations of one Grant; each keeps its declared mode.
on storeTour
  tell store
    set "visits", 1
    get "visits"                    -- immediate answer in `it`
    increment "visits", 1
  end tell
end storeTour
-- An Operation may declare Argument Labels, written between its arguments
-- just like a Handler's. They only help it read: the loader checks them
-- against the Grant, and the call is the same with or without them.
on operationLabelsTour ship
  ask world to dock ship at "red hangar"    -- labelled
  ask world to dock ship, "red hangar"      -- the same call, positional
  tell world to moor ship at 3 facing "north"
end operationLabelsTour
-- If `dock` is also a Host Command, it has two Selectors: `dock` and
-- `dock:at:`. A Handler declared with the same labels takes the labelled one.
on dock ship at bay
  say ship & " docks at " & bay
end dock
on hostCommandLabelsTour
  dock "pass" at "red hangar"       -- `dock:at:`: the Handler above
  dock "pass", "red hangar"         -- `dock`: still the Host Command
end hostCommandLabelsTour
-- Store writes commit or roll back with the current Segment. They are not
-- one transaction across waits. Optional Grants also include SQLite, HTTP and
-- user interaction; a Host must explicitly supply them.
-- Hosts can declare paired Operations as a Capability Scope. The Core
-- attempts abandonment if the Run ends with it open, even on a Limit Fault.
-- Open scopes forbid suspension and Joins; closing a scope is not rollback.

-- The optional `http` Grant serves HTTP. Each request arrives as a message,
-- and the Run it starts answers it. `northtalk server.talk` runs this as is.
on start args
  ask http to serve "api", "/hello" and wait     -- answers {host, port}
  say "listening on port " & the port of it
end start

on httpRequest request                           -- the default message name
  put the name of the query of request otherwise "world" into who
  ask http to respond the exchange of request, {status: 200, json: {hello: who}}
end httpRequest

-- 17. Less common constructs (ADR 0007, 0011, 0013, 0060, 0064, 0194, 0195, 0196)

-- Each of these has a plainer form, using only what came above, that does
-- the same job. Computed message names and send spreads above are like this too.

script variable pending = 0

-- The pin `^` compares with an existing variable instead of binding a name.
on answered {id: ^pending, answer: a}
  say a
end answered
-- Plainer form: on answered {id: i, answer: a} where i = pending

on rareTour s
  put code point 1 of s into cp     -- instead: work in Characters
  put <"<", body: text lazily, ">"> into angled   -- instead: a narrower element
end rareTour
-- A pinned outer variable can also size a Binary Pattern field:
on firstBytes data, n
  match data
    when << head: ^n bytes, ... >> then return head
  end match
end firstBytes
-- Plainer form: `when << ...rest >>`, then `bytes 1..n of rest`.

-- A Recovery Offer lets a caller choose an action before failed frames unwind.
function parseRows lines
  put [] into rows
  repeat for each line in lines
    try
      put line as number after rows
    offer useValue value
      put value after rows
    end try
  end repeat
  return rows
end parseRows
on recoveryTour
  try
    put parseRows(["5", "bad", "7"]) into parsed
  catch {code: "can't convert"} before unwind
    choose offer useValue(0)
  end try
  -- parsed is [5, 0, 7]: the callee kept its accumulated rows.
end recoveryTour
-- Policy selection cannot suspend. The chosen action continues after its
-- offering try; it does not retry the failed expression or roll back effects.
-- `offerAvailable("useValue", 1)` checks name and optional arity; `availableOffers()`
-- lists active `{name, arity}` offers. Standard Library loops (`list.map`,
-- `filter`, `reduce`, etc.) offer canonical `skip`, `useValue(value)` and `stop`.
-- The debugger and Folio can also pause at an uncaught Error so a person can
-- `:choose` an offer or `:unwind`.
-- Plainer alternative: pass an explicit policy callback to the parser.
```

For more, including declaring your own offers and a waiting back-off policy, see [Errors and Recovery Offers](guides/errors-and-recovery.md), and [the contact import Example Host](../impl/ts/examples/imports/README.md) for a whole Host built on them.

## Further reading

- [NorthTalk Workshop](https://northtalk.org/learn/): interactive Lighthouse lessons in the browser.
- **Language guides:** [Shapes](guides/shapes.md), [Messages, waiting and Joins](guides/messages-and-joins.md), [Errors and Recovery Offers](guides/errors-and-recovery.md), [Text, Chunks and Patterns](guides/text-and-patterns.md), [Paths and nested data](guides/paths-and-data.md) and [Units, Quantities and Time](guides/units-and-time.md).
- [Common idioms](idioms.md): the shortest way to do everyday tasks, such as defaults, computed keys, template fills and skipping failing items in Standard Library loops.
- [How NorthTalk runs](concepts.md): Hosts, Script Groups, Pumps, Fuel, Traces and saves.
- [The REPL](../README.md#the-repl) and [Folio](https://northtalk.org/folio/): run and explore Scripts.
- Example Projects in Folio: [The Lighthouse Mystery](https://northtalk.org/folio/lighthouse), [Tetris](https://northtalk.org/folio/tetris), [Canvas Tetris](https://northtalk.org/folio/canvas-tetris), [Sonar](https://northtalk.org/folio/sonar) and [First Sounds](https://northtalk.org/folio/first-sounds), each opened as your own editable copy.
- [Testing Scripts](../tooling/cli/README.md#testing-scripts): black-box Test Scripts and Transcripts.
- [Standard Capabilities](../spec/07-libraries-and-the-standard-library.md): Store notifications, SQLite, HTTP and user interaction.
- [`GLOSSARY.md`](../GLOSSARY.md): the glossary.
- [`docs/adr/`](adr/): every decision and why it was made.
- [`corpus/examples/orders-pricing/`](../corpus/examples/orders-pricing/): two Scripts talking to each other, as a conformance case.
