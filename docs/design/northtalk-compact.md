# NorthTalk Compact

**Experimental design proposal and prototype brief.** Compact gives programmers a
brace-based way to write NorthTalk Scripts and Libraries in `.nt` files. Existing
`.talk` files keep their spelling and behaviour. Both remain supported as peers.
The examples, commands and package below describe the proposed implementation.
The [NorthTalk Spec](../../spec/README.md) governs what the Cores accept today.

**Recommendation.** Allow 5–8 person-weeks to deliver a first working subset
through the existing CLI. Test [dynamic indexing](#keys-and-chunks) and
[evaluation order](#a-translation-that-needs-temporaries) first. These are
the two places most likely to require changes to the translation strategy.
The [delivery plan](#delivery-and-effort) estimates 22–39 person-weeks for
the full proposal, including editor support.

A programmer should be able to write this Script, run it with `northtalk hello.nt Alex`
and see `Hello Alex`. With no arguments it should print `Hello Guest`.

```nt
on start(args) {
  name = args[0] ?? "Guest"
  say(`Hello ${name}`)
}
```

The transpiler can emit this ordinary NorthTalk Script.

```talk
on start args
  put item 1 of args otherwise "Guest" into name
  say `Hello ${name}`
end start
```

The first argument is at index `0` in Compact and position `1` in traditional
NorthTalk. Both Scripts receive exactly the same list. An empty first argument
stays empty because only Nothing triggers `??`.

## What we are building

Compact is for programmers who already know a language such as TypeScript or Lua
and want NorthTalk's sandbox, message handling, exact decimals and Host-controlled
effects. Familiar notation carries no promise of source compatibility with either
language. A Script has a mailbox, a function cannot suspend, conditions require
booleans, and assigning a collection gives the new binding value semantics.

Choose the syntax once per file. A Host may register a Library written in either
syntax and load Scripts written in either syntax into the same Group. Imports,
Selectors, replies and values cross that boundary unchanged. No language mode
travels with a value. There is no inline `talk { … }` escape hatch.

**Full expressive coverage is the destination.** The first release covers the
[foundation and core scripting milestones](#delivery-and-effort). Until a feature
is supported, reject it at its source location. Keep traditional NorthTalk
available for whole files at every stage. Compact remains experimental while we
validate the design on real Scripts.

The first implementation is a browser-compatible TypeScript transpiler. Both
Cores already load the emitted text, including the Zig Core embedded by Go and
Elixir Hosts. Those Hosts can consume precompiled files without a JavaScript
dependency. Direct loading of `.nt` by those Hosts is a separate future decision.

## Writing a Script

This example adapts the [basket example](../../examples/property-tests/basket.talk).
The discount applies only above 50. The two lines total 53.50 before discount.
The Script prints `48.150`, retaining the trailing zero from multiplication.

```nt
fn total(items) {
  sum = 0
  for item in items {
    sum += item.price * item.quantity
  }
  return sum > 50 ? sum * 0.9 : sum
}

on start(args) {
  basket = [
    {price: 12.50, quantity: 3},
    {price: 8.00, quantity: 2},
  ]
  say(total(basket))
}
```

One possible translation follows. Keeping the decimal spellings matters because
the [number model](../../spec/03-values.md#numbers) retains trailing zeros.

```talk
function total items
  put 0 into sum
  repeat for each item in items
    add item's price * item's quantity to sum
  end repeat
  return if sum > 50 then sum * 0.9 else sum
end total

on start args
  put [{price: 12.50, quantity: 3}, {price: 8.00, quantity: 2}] into basket
  say total(basket)
end start
```

### Source conventions

- Use two spaces, opening braces on the same line and no semicolons. A newline
  ends a statement. A closing block brace can finish the last statement on its
  line. Parentheses around conditions and trailing commas in delimited lists
  are optional. Prefer double quotes when formatting.
- Continue expressions inside parentheses, brackets, map literals and other
  expression delimiters, or after a trailing binary operator or comma. A block
  restores statement boundaries, including inside a Lambda.
- Use `//` for a line comment, `/* … */` for a block comment and `///` for
  declaration documentation. Emit `--|` documentation on the declaration it
  describes. Preserve line boundaries across comments.
- Single and double quotes take escapes. Backticks take escapes and `${…}`
  interpolation. Fences of three or more double quotes delimit raw text.
  Use the [fenced text rules](../../spec/01-lexical-structure.md#fenced-text)
  for escapes and multiline margins. Decode and re-encode values safely. For
  instance `"a\nb"` in Compact needs an actual line feed in the resulting value.
  Ordinary [NorthTalk double quotes](../adr/0029-text-literals-have-no-escapes-and-line-breaks-are-built-in-constants.md)
  would preserve the backslash. Literal `${…}` must stay literal when emitted
  inside backticks.
- Keep names case-sensitive and reserve few words. A Compact-only local such
  as `add` may need a fresh name in the output. Preserve lexical references,
  map shorthand keys, labels and externally visible names. A public
  `fn add(a, b)` cannot be exported under that spelling today. Diagnose the
  conflict at `add` and suggest a representable name. Never silently change a
  Library export, message, Script Variable visible to a Host or observable
  Function Value name.

### Bindings, Shapes and Libraries

```nt
use { trim as tidy } from text

state customers = []
const minimumAge = 18

shape Customer = {
  name: text,
  age: number,
  email?: text,
}

on register(customer: Customer) where customer.age >= minimumAge {
  customer.name = tidy(customer.name)
  append customer to customers
  return true
}

on register(other) {
  return false
}

fn names() {
  return [customer.name for customer in customers]
}
```

`state` declares a Script Variable shared by that Script's Runs. `const`
declares a Constant. Retain NorthTalk's load-time restrictions on initialisers
and trailing function defaults. Only declarations occur at top level.

An assignment updates an existing writable binding or establishes a body local.
A branch or loop adds no new local scope. A local starts as Nothing on entry
unless supplied as a parameter. `let [head, ...tail] = xs` destructures and
raises `no match` on failure. It introduces no immutability. Lambdas such as
`(n) => n * 2` capture locals by value, read-only, and see live Script Variables.
See [names and locals](../../spec/04-expressions-and-statements.md#names).

Annotations express [Shapes](../guides/shapes.md). A mismatch on an `on`
parameter skips that clause. A mismatch on an `fn` parameter raises `wrong kind`.
Use existing names including `text`, `number`, `boolean`, `list`, `map`, `bytes`
and `nothing`. In a Shape Map, `email?: text` allows omission and requires text
when present. A trailing `...` admits extra keys. Unit fields such as
`amount: GBP` are valid in Shape declarations. A parameter accepts a Kind,
`integer` or a Named Shape. Give a Unit or compound Shape a name first.
For example, declare `shape Weight = kg` and use `weight: Weight`.

Libraries export definitions by default. `private fn normalise(s) { return tidy(s) }`
is internal to its Library. Only Scripts can declare `state`. Only Libraries
can mark definitions `private`.
Keep [Library registration and imports](../../spec/07-libraries-and-the-standard-library.md#libraries)
under Host control. `use { filter, map as transform } from list` selects names
from a registered Library. It performs no filesystem lookup and re-exports
neither name.

### Expressions

| Compact | Meaning or traditional spelling |
| --- | --- |
| `x = e`, `x += e`, `x -= e`, `x *= e`, `x /= e` | Assignment and arithmetic statements on a writable Container |
| `+`, `-`, `*`, `/`, `%`, `div`, `**` | Decimal arithmetic with `mod`, integer `div` and power `^` |
| `a & b` | Text concatenation with NorthTalk text conversion |
| `==`, `!=`, `<`, `<=`, `>`, `>=` | Equality, inequality and ordering |
| `!`, `&&`, `\|\|` | Boolean negation and short-circuit conjunction and disjunction |
| `v ?? fallback`, `user?.name` | `otherwise` and optional key read |
| `ok ? yesValue : noValue` | `if ok then yesValue else noValue`, evaluating only the chosen branch |
| `x in xs`, `x is number`, `x as number` | Membership, Shape or Kind test, conversion |
| `s matches p`, `1..10` | Text Pattern match, inclusive Range |
| `[head, ...tail]`, `{...user, name}` | Spread and shorthand, with static map keys |

Use `nothing` throughout. Zero, false and empty text are present values. The
emitter must parenthesise expressions according to their parsed structure.
Pin precedence in the Compact grammar, especially unary minus with power,
`!` with equality, and mixtures of `??`, `||` and ternaries.

Quantities keep [NorthTalk's Units](../../spec/01-lexical-structure.md#units).

```nt
weight = 5 kg + 250 g
speed = 500 mi / 4 hr
metric = speed as km/hr
gravity = 9.81 m/s^2
wait 500ms
wait 4 bars
```

A suffix attaches to a numeric literal. Use `n as kg` with a variable.
Spacing distinguishes division in `500 mi / 4 hr` from the compound Unit
`mi/hr`. Preserve `^` inside Units even though expression power uses `**`.

## Indexes, positions and shared data

**Brackets count from zero. Positions count from one.** The syntax fixes this
choice. There is no per-file switch. Use indexes for list elements, text
Characters, bytes, Path segments and elements of integer Ranges. A Character
is a Unicode grapheme cluster. Negative indexes count from the end.

```nt
fruit = ["apple", "pear", "fig"]
basket = fruit
basket[0] = "plum"            // fruit[0] is still "apple"
last = fruit[-1]              // "fig"
pair = fruit[0:2]             // ["apple", "pear"]
rest = fruit[1:]              // ["pear", "fig"]
prefix = fruit[:-1]           // ["apple", "pear"]
empty = fruit[:0]             // []
start = (10..12)[0]           // 10
```

For an integer index `i`, convert `i >= 0` to `i + 1` and leave negative
indexes alone. Evaluate `i` once. Keep the existing kind checks, missing-value
rules and [chunk write behaviour](../../spec/04-expressions-and-statements.md#writing-chunks).
For example, reading past a list gives Nothing, reading past text gives empty
text, and a list write beyond its end pads with Nothing. A character write
past the end fails. A map requires a text key. Never coerce `"0"` to an index.

For a source sequence of length `n`, resolve each slice's
negative bound relative to `n`, clamp to `[0, n]`, and default omitted bounds to
`0` and `n`. The start is inclusive and the end exclusive. After normalisation,
a nonempty slice `[a:b]` selects traditional positions `(a + 1)..b`. A read with
`b <= a` yields the appropriate empty value. Handle emptiness explicitly.
`0..-1` cannot stand for an empty slice when `-1` selects the last element.
Keep `a..b` inclusive as an ordinary Range. Specify empty slice writes separately
before accepting them, since traditional reversed-range writes fail.

### Keys and chunks

```nt
data = {length: 99}
count = data.length           // 1, the built-in property
stored = data["length"]       // 99, the key
city = user.address?.city ?? "Unknown"

name = report[line 2][word 1]
report[line 2][word 1] = "Alex"
middle = sentence[word 1:4]
delete sentence[word -1]
```

The read of `name` corresponds to `word 2 of line 3 of report`. A chunk
selects part of the original text and preserves intervening delimiters.
The write replaces one part and rebinds the root once. A chain of splits and
joins would lose spacing. Optional key reads follow the [existing key rules](../../spec/04-expressions-and-statements.md#keys-and-properties),
including the distinction between a missing key and a wrong receiver kind.

A dynamic `x[k]` is a central prototype risk. Given `x = "fast,pan"`,
`x[0]` should yield `"f"`. The translation `item 1 of x` yields `"fast"`.
Use `character 1 of x` for a Character and `item 1 of x` for the explicit
chunk `x[item 0]`. A computed map
key and a byte access also use different operations. The transpiler must
select the correct operation from the actual values when their kinds are
unknown. Prove the read, write and delete cases, including nested updates,
before promising general bracket support. Never assume that an unchecked
variable contains a list.

### Keeping public data stable

| Boundary | Contract |
| --- | --- |
| Script, Host or Library call | Pass numbers unchanged. Document whether a parameter accepts an index or a position. |
| Existing `indexOf`, `offset`, `lastOffset` | First match is position 1. A miss is 0. Keep these results in both syntaxes. |
| Proposed `findIndex(xs, x)` | First match is index 0. A miss is Nothing. Check for a miss before subtracting one, since `-1` selects the last element. |
| Paths | `/users/1/name` identifies the first user. `pointerPath("/users/0/name")` from the JSON Library produces that same Path. |
| Match and capture ranges | Keep one-based inclusive Ranges. For a present range `r`, use `rangeStart(r) - 1` and `rangeEnd(r)` as slice bounds. An empty `1..0` becomes `[0:0]`. |
| Counts and error fields | Keep pass counts, Join failure positions and existing error data as defined by the Spec. Report the authored subscript in user-facing context. |

Provide explicit index and match-bound helpers to both syntaxes. Until new
Standard Library entries are agreed, prototype these as ordinary Library
functions or paired fixtures. Adding exports to the shared Standard Library
requires the [normal Spec process](../agents/spec-changes.md). Simply changing
the result of a familiar Library call based on its caller would break mixed
projects.

## Collections and control flow

```nt
xs = [2, 3]
prepend 1 to xs
append 4 to xs
append ...[5, 6] to xs
delete xs[0]

for i, value in xs {
  say(`${i} = ${value}`)
}

for {key, value} in settings {
  say(`${key} = ${value}`)
}

squares = [n * n for n in xs if n % 2 != 0]
```

`append ys to xs` adds one element, even if `ys` is a list. `append ...ys to xs`
splices its elements. Both `append` and `prepend` accept nested Containers.
An ordinary `customer.name = "Alex"` rebinds a value. Write
`set button.label = "Continue"` for a Host Object property change. Preserve
the Host crossing and access checks even for `set me.position.x = 100`.

| Compact | Execution |
| --- | --- |
| `if ok { … } else { … }` | Test a boolean and select one branch |
| `for user in users { … }` | Walk a snapshot in order |
| `for i, user in users { … }` | Bind a zero-based iteration index and value |
| `for {key, value} in settings { … }` | Destructure map entries in insertion order |
| `for i in 10..1 by -2 { … }` | Walk the inclusive Range with a signed step |
| `repeat 5 { … }`, `while ok { … }`, `until done { … }`, `loop { … }` | Fixed count, pre-tested condition or indefinite repetition |
| `break`, `continue` | Leave or advance the innermost loop |
| `counting n` | Preserve NorthTalk's pass count, starting at 0 before the loop and 1 on the first pass |

Translate a comprehension using the collecting behaviour of
[`repeat`](../../spec/04-expressions-and-statements.md#repeat). The example
collects `[9, 25]`. A skipped or interrupted iteration contributes nothing.
Retain a statement form for loops that need a partially accumulated result.
A comprehension inside a conditional or Lambda must run only when that
expression is reached.

```nt
match message {
  {type: "invoice", amount: a} as invoice where a > 1000 => {
    send approvals.review(invoice)
  }
  {type: "invoice"} as invoice => { call file(invoice) }
  [first, ...rest] => { say(first) }
  _ => { say("Unknown message") }
}
```

Try patterns and Guards in source order. Bind only after the entire pattern
and its Guard succeed. Use the same rules for Handler Clauses.

## Calls, messages and effects

A dot after `send` identifies the receiver and message. A dot after `ask` or
`tell` identifies the Grant and Operation. The example assumes an `approvals`
Script and a local `ship` Handler supplied by the project.

```nt
on submit(order) queued {
  verdict = wait send approvals.review(order)
  if verdict == "approved" {
    call ship(order)
  }
  return verdict
}

on move(piece: text, from startSquare: text, to endSquare: text) {
  say(`${piece} moves from ${startSquare} to ${endSquare}`)
}
```

| Compact | Traditional NorthTalk |
| --- | --- |
| `total = calculate(order)` | `put calculate(order) into total` |
| `call ship(order)` | `ship order` |
| `wait call blink()` | `blink and wait` |
| `send warehouse.ship(order)` | `send ship with order to warehouse` |
| `verdict = wait send approvals.review(order)` | `send review with order to approvals into verdict and wait` |
| `nowValue = ask clock.now()` | `ask clock for now into nowValue` |
| `wait ask http.serve("site", "/")` | `ask http to serve "site", "/" and wait` |
| `tell console.write("Hello")` | `tell console to write "Hello"` |
| `say("Hello")` | `say "Hello"`, the console shorthand |
| `send board.move("knight", from: "g1", to: "f3")` | `send to board: move "knight" from "g1" to "f3"` |

`call` follows Command Call resolution. A local Handler runs in the caller's
Run. `send` queues a separate message even when sent to `me`. Function-style
Handler calls cannot suspend. Keep suspension visible at each waiting call.
Ordered Argument Labels make `move:from:to:` a different Selector from `move`.
Operation labels use the Operation Declaration and leave its name unchanged.

A statement with a Result Target sets the target and `it` according to the
[Result Target rules](../../spec/04-expressions-and-statements.md#result-targets).
Keep targets restricted to a bare writable name. `x = f(y)` is an ordinary
expression assignment and leaves `it` alone. An immediate `ask` inside a larger
expression also leaves `it` alone. The grammar must distinguish a standalone
`ask` with a target from an embedded expression and specify a spelling for
each. Never turn a suspending statement into a general expression.

Use repeated `on` clauses with optional `where` Guards. Suffixes go at the
end of the Handler head, after any Guard. Choose at most one of `queued`,
`dropping` and `replacing`. The default allows interleaving at Suspension
Points. A `deciding` Handler cannot also be `queued`. Keep `pass` for the
Message Path and `veto` for Decisions, with their existing placement checks.

Only `on error` accepts `during name`. In `on error(e) during msg { … }`,
`msg` describes what started the failed Run. It holds `{name, args}` for a
message or `{fn, args}` for a Function Value call. See
[uncaught errors](../../spec/06-errors-and-limits.md#uncaught-errors).

### Joins and recovery

```nt
on compare(stations) {
  wait all {
    for station in stations {
      wait send me.allReadings(station)
    }
  }
  return it
}
```

A reached waiting send or suspending Operation starts a Join Member. Its
result is unavailable inside the block. The Join can suspend once at the
closing brace. `wait all` fails fast, `wait first` takes the first success,
and `wait each` collects outcome maps. Preserve the [Join rules](../../spec/05-handlers-messages-and-scheduling.md#joins)
for errors, empty membership, abandonment and the timing of Result Targets.

```nt
fn parseRows(lines) {
  rows = []
  for line in lines {
    try {
      append line as number to rows
    } offer useValue(value) {
      append value to rows
    } offer skip() {
      continue
    }
  }
  return rows
}

on start(args) {
  try {
    parsed = parseRows(["5", "bad", "7"])
  } recover {code: "can't convert"} {
    choose useValue(0)
  }
  say(parsed)
}
```

The result is `[5, 0, 7]`. `recover` means `catch … before unwind` and
`choose` selects an active Recovery Offer by name and exact arity. Selection
cannot suspend. The action runs in the retained frame, then normal flow
continues after the offering `try`. Falling through a recovery policy declines
it. Retain ordinary `throw`, `catch` and `finally` and the prescribed
[cleanup order](../../spec/04-expressions-and-statements.md#recovery-offers).

## Implementation and tooling

### Package and CLI

Place the proposed `@northtalk/compact` package under `tooling/compact/`. Keep
parsing, translation and source maps free of Node, Bun, filesystem and DOM
dependencies. Build the file and terminal interface in the [CLI](../../tooling/cli/README.md#running-a-script).
The following API illustrates the intended separation.

```ts
import { transpile } from "@northtalk/compact"

const result = transpile(source, { filename: "hello.nt", manifest })
if (result.ok) {
  // Load result.source and retain result.map for this exact output.
} else {
  // Show result.diagnostics at positions in hello.nt.
}
```

```sh
northtalk hello.talk Alex
northtalk hello.nt Alex
northtalk transpile hello.nt
northtalk transpile hello.nt -o hello.talk
```

Route `.nt` files through the package in memory before loading. Keep the
basename as the Script name, pass command-line arguments to `start` as one
list, and retain the Runner's exit and Grant rules. Explicit transpilation
prints source to stdout or writes the requested file. Send errors to stderr,
return a failure status and emit no partial Script. Keep generated files out
of directories where the test runner would discover duplicate Scripts.

### Translation pipeline

1. Tokenise Compact with original spans and comments. Track string,
   interpolation, Unit, Path and pattern contexts.
2. Parse into a Compact syntax tree. Keep assignments, Host writes, calls,
   sends, waits and Join Members distinct. Design a separate formal grammar,
   with positive and negative examples, alongside a translation rule for each
   production. Reference the [Spec](../../spec/README.md#chapters) for shared
   behaviour. Leave the existing `.talk` grammar and reference parser intact.
3. Resolve declarations, bindings, imports, selectors and Operation metadata.
   Use the standard declarations by default and accept a [Host Manifest](../../spec/09-embedding.md#the-host-manifest-format)
   for custom bindings. For instance, the declared Ask Word chooses `for` in
   `ask clock for now` and `to` in `ask http to serve`. Diagnose missing or
   ambiguous declarations at the operation. A manifest describes a Host.
   Only the real Host grants access.
4. Translate to ordinary NorthTalk constructs. Allocate fresh names
   deterministically across each body and its captures. Preserve source
   evaluation order, short-circuiting, effects and scope. Reject unsupported
   constructs before emission.
5. Emit stable, readable `.talk` text and a map to the original source together.
   Run the existing Core's checks at load. Keep the Core authoritative for
   binding, Grant, suspension and resource checks.

### A translation that needs temporaries

```nt
rows[getRow()][getColumn()] = calculate()
```

Compact calls `getRow`, `getColumn` and `calculate` once each, in that order.
A direct `put calculate() into item getColumn() of item getRow() of rows`
would call them in reverse order and use the wrong index base. For a known
list of lists with known nonnegative indexes, one valid expansion is

```text
put getRow() into _row
put getColumn() into _column
put calculate() into _value
put _value into item (_column + 1) of item (_row + 1) of rows
```

In a CLI check with both index functions returning zero and `calculate()`
returning 42, adding one to each inline index still recorded
`["value", "column", "row"]`. The expansion above recorded
`["row", "column", "value"]` and produced `[[42]]`. A test that checks only
the final list would miss this bug.

Choose fresh names, use the signed conversion for general indexes and
keep a single root update. The
[Container lowering rules](../../spec/08-the-abstract-machine-and-the-cost-model.md#containers)
explain why textual substitution is insufficient.

Test a failure in each operand. A failed `getRow()` must prevent the other
calls. A temporary for `fallback()` in `x ?? fallback()` must stay inside the
selected branch. Introducing a helper can change `it`, call depth, lifetime
of retained values and eligibility in Guards. Where a correct expansion is
unavailable, report the limitation and record the failing example for the
native parser decision.

### Diagnostics, saves and resource limits

Compose the [Core's source map](../../spec/08-the-abstract-machine-and-the-cost-model.md#the-source-map)
with generated-to-authored spans. Map a failing operator to the operator and
a generated index conversion to its subscript. Associate synthetic statements
with the nearest authored construct. Preserve the original diagnostic code.
Report the authored file, line and column for parser errors, load diagnostics
and runtime failures that carry a position. Never invent a location when the
Host supplies none.

Use [one-based Unicode scalar columns](../../spec/01-lexical-structure.md#source-text)
and convert to editor coordinates at the boundary. Test CRLF, tabs,
non-BMP text, interpolation and generated multi-line code. An editor showing
`numbers[0] / 0` should highlight the slash for division by zero. Keep raw
Trace positions intact. Reformatting output invalidates its map.

Pin generated text and maps to the input, declarations and transpiler version.
Identical inputs must produce identical bytes. Retain the generated source
used for a [save or restore](../../spec/10-save-and-restore.md#source-modes).
A change in emission can change source identity even if outputs look the same.

The transpiler operates on untrusted input before runtime Fuel is available.
Bound nesting, source size, intermediate growth and output size. Test malformed
and deeply nested input, comment and string escaping, and adversarial name
collisions. Never evaluate user code during translation. Keep all effects
behind the existing sandbox. The [Cost Model](../../spec/08-the-abstract-machine-and-the-cost-model.md)
charges the emitted Script in full. Report additional Fuel, allocation and
retained state. Extra work can move a preemption or trigger a limit earlier.

## Verification

Keep paired Compact and handwritten examples with the transpiler tests.
Reuse scenarios from the [Conformance Corpus](../../corpus/README.md) without
rewriting its expectations. For each fixture, use the same inputs, Grants,
clock and scripted replies in the [same Host on both Cores](../../impl/ts/examples/core-switch/README.md).

| Comparison | Acceptance rule |
| --- | --- |
| Handwritten and generated source on each Core | Under sufficient budgets, compare results, visible state, messages, effect order, errors and recovery. Check intended differences explicitly, including zero-based access and authored evaluation order. |
| The same generated source on TS and Zig | Require exact agreement under the existing Trace and cost rules. Exercise replay with and without save/restore where applicable. |
| Compact source and author-facing tools | Check stable output, diagnostic codes and mapped spans, including negative fixtures. Verify CLI stdout, stderr and exit status. |

Separate differences in Fuel, allocation, identity and source locations between
two source texts from disagreements between Cores on one text. Test low
budgets separately to expose changes in preemption, cancellation and failure.
Record overhead for dynamic subscripts, nested writes and loop-heavy Scripts.

Start with the greeting and basket above. Adapt the [basket property test](../../examples/property-tests/basket.test.talk)
to check that reordering preserves the total. Add boundary cases for negative
indexes, a missing search result, an empty first match, and grapheme clusters.
Exercise [chunk padding](../../corpus/text-model/chunk-write-padding/),
[Nothing defaults](../../corpus/nothing-defaults/), [Paths](../../corpus/paths/),
[collecting](../../corpus/collecting/) and [Recovery Offers](../../corpus/recovery-offers/).
Include a conventional caller of a Compact Library and the reverse.

Before stabilising the syntax, port the [HTTP example](../../examples/http/hello.talk),
[property tests](../../examples/property-tests/), [webhook rules](../../impl/ts/examples/webhooks/rules.talk)
and a Folio Script with real Host Objects and event handling. Record any
unsupported features, misleading diagnostics and measurable overhead.

## Delivery and effort

These are planning ranges in **person-weeks** for one engineer familiar with
the repository. Each row includes tests and documentation. They assume reuse
of the Cores and CLI, successful translation of dynamic access and no native
grammar changes. Re-estimate after the first three experiments below.

| Milestone | Scope and exit criterion | Estimate |
| --- | --- | ---: |
| 1. Foundation | Grammar sketch, lexer, parser, spans, emitter, package API and CLI. Run the greeting and map a deliberate failure. | 2–3 |
| 2. Core scripting | State, Constants, functions, Handlers, expressions, collections, zero-based access, slices, branches and loops. Run the basket and compare paired cases on TS and Zig. | 3–5 |
| 3. Integration | Messages, suspension, labelled calls, Shapes, imports, manifests and Capabilities. Exercise mixed files and the HTTP example. | 3–5 |
| 4. Expressiveness | Pattern matching, comprehensions, chunks, Paths, Units and text patterns. Verify nested writes and spans. | 4–7 |
| 5. Full coverage | Joins, event waits, timeouts, Decisions, queueing policies, recovery, binary patterns and remaining grammar. Account for each production in the coverage matrix. | 5–9 |
| 6. Tooling | Formatter, highlighting, LSP, debugging and Folio integration. Demonstrate editing and stepping through an authored Script. | 5–10 |

Ship milestones 1 and 2 together as the first experimental prototype.
Early tooling work can start alongside milestone 2. Milestones 3 and 4 can
proceed in parallel once milestone 2 lands. The
[implementation tracker](https://github.com/odogono/odgn-talk/issues/2664)
records dependencies and acceptance criteria.

Allow **5–8 person-weeks** for that prototype and **22–39 person-weeks**
cumulatively through tooling. These estimates exclude a native parser in either
Core and ongoing maintenance as NorthTalk evolves.

### First experiments and remaining decisions

1. **Dynamic brackets.** Translate reads and nested writes through unknown
   kinds with effectful operands. Include a Guard, a short-circuit expression
   and a failing assignment. Check order, evaluation count and cost.
2. **Source mapping.** Trace a load error, a runtime failure and a generated
   temporary back through Unicode source. Check that reload uses the right map.
3. **Names and state.** Try conflicting local and public names, Lambda
   captures, a suspended Run and a save. Check that temporaries do not alter
   public names or retain unbounded state.

The operator precedence table, Milestone 2's slice-write deferral and the
outer-scope visibility of an indexed loop binding are now specified in
[`tooling/compact/GRAMMAR.md`](../../tooling/compact/GRAMMAR.md). Before
freezing the full grammar, settle slice-write semantics, chunk selectors versus
computed keys, `:` in slices versus ternaries and labels, and the spelling of
statement collection, computed sends, event waits and binary patterns. Document
the exact helper names, manifest conflicts, translation limits and source map
format. Examples in this proposal establish the intended behaviour for the forms
shown.

### When to consider native parsers

Keep transpilation while it preserves observable behaviour at an acceptable
measured cost. Revisit native parsing if required constructs cannot be emitted
faithfully, generated temporaries change observable behaviour, overhead makes
representative Scripts miss their budgets, or Hosts need direct `.nt` loading
without a translation step. Bring a minimal failing example or measurements
for each reason.

A native implementation would need a specified Compact grammar, equivalent
checking and lowering in both Cores, original source locations, conformance
cases and updates to embedding and tooling consumers. Follow the
[Spec change guide](../agents/spec-changes.md) and the
[parity decision](../adr/0009-twin-cores-held-to-bit-for-bit-parity.md)
before committing to that ongoing cost.
