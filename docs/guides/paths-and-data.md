# Paths and nested data

> This is an informative guide to working with maps, lists, optional reads, `otherwise`, Paths (`/a/2/b`), `at`, Path Patterns and JSON in NorthTalk. The rules are in [the spec](../../spec/04-expressions-and-statements.md#paths), and where the two disagree, the spec wins. Capitalised terms are defined in the [glossary](../../GLOSSARY.md). Each `talk` block with `-->` lines is run through `bun run northtalk` in CI; blocks without `-->` show Scripts that rely on Host-supplied Grants or peer Scripts.

NorthTalk has **Value Semantics**: every list and map is immutable from the outside, so modifying a Container rebinds its variable and never mutates another variable's copy. Maps preserve insertion order and support shorthand, spreads, key-membership tests and direct iteration.

## Working with maps and lists

Maps take three entry forms: explicit `key: value`, shorthand `name` (for `name: name`), and spread `...other` (later keys win, keeping the first position of an overridden key). Lists also support `...other` spreads and 1-based indexing:

```talk
put {name: "Ann", age: 34} into person
put {...person, age: 35} into older
put "blue" into team
put {team, score: 10} into entry
say older
--> {name: "Ann", age: 35}
say entry
--> {team: "blue", score: 10}
```

Test whether a map has a key with `is in` (true even when the key's value is `nothing`), walk its entries in insertion order with `repeat for each {key, value} in m`, and write dynamic keys with parentheses (`the (k) of m`):

```talk
put {a: 1, b: nothing} into m
say "b" is in m
--> true
put "c" into k
put 3 into the (k) of m
repeat for each {key, value} in m counting i
  say i & ": " & key & "=" & value
end repeat
--> 1: a=1
--> 2: b=nothing
--> 3: c=3
```

## Missing keys, `optional` reads and `otherwise`

Reading a missing key on a map returns `nothing`, whereas reading a key on `nothing` raises `wrong kind`. Prefix a step with `optional` (`the optional k of x`) to return `nothing` when either the key or `x` is missing, and pair it with `otherwise` for a default.

`otherwise` replaces **only** `nothing` — `false`, `0` and `""` are kept:

```talk
put {name: "Ann", retries: 0} into cfg
say the optional city of the optional address of cfg otherwise "unknown"
--> unknown
say the retries of cfg otherwise 3
--> 0
```

`the optional k of x` also works on Host Objects (returning `nothing` when the Object Kind does not declare `k`), so one spelling works on both maps and Host Objects.

## Paths (`/a/2/b`) and `at`

A **Path** is its own value kind that names a location inside nested maps and lists, written like a JSON Pointer except list positions count from **1** (negative from the end). `/` alone is the empty Path.

Read through a Path with `x at p`. Any missing key, out-of-bounds item or `nothing` along the way returns `nothing` instead of raising, so `otherwise` gives a clean default. Use `${expr}` for one computed segment and `${...expr}` to splice another Path or list of segments:

```talk
put {reviews: [{by: "Ann"}, {by: "Bo"}], stock: 4} into product
say (product at /reviews/2/by)
--> Bo
say (product at /reviews/9/by otherwise "anon")
--> anon
put 1 into i
put /reviews/${i}/by into spot
say (product at spot)
--> Ann
put /reviews into base
say (product at /${...base}/-1/by)
--> Bo
```

### Writing and deleting through a Path

`x at p` rooted in a variable is a **Container** for `put`, arithmetic commands and `delete`. Writing never creates missing parent maps or lists (a missing parent raises `wrong kind`); only the last step may add a new map key, or write past a list's end, padding with `nothing`:

```talk
put {reviews: [{by: "Ann"}, {by: "Bo"}], stock: 4} into product
put "Cy" into product at /reviews/1/by
add 1 to product at /stock
delete product at /reviews/2
say (product at /reviews/1/by) & ", stock " & (product at /stock) & ", count " & (the length of the reviews of product)
--> Cy, stock 5, count 1
```

### Path Patterns

A **Path Pattern** works anywhere Destructuring is allowed (`match`, `let`, Handler heads). Follow the Path with `is <pattern>` to bind or test the value at that location, or omit `is` to test only that the Path exists:

```talk
on route order
  match order
    when /customer/tier is "gold" then return "priority"
    when /refund then return "refund"
    when /lines/1/sku is sku then return "first: " & sku
    else return "standard"
  end match
end route

on start args
  say route({customer: {tier: "gold"}})
  --> priority
  say route({refund: nothing})
  --> refund
  say route({lines: [{sku: "A1"}]})
  --> first: A1
end start
```

### Paths as values and conversions

Paths can be stored, passed, compared with `=`, iterated with `repeat for each`, and sliced with `item` / `items` (read-only — `items 1..-2 of p` is the parent Path). Convert between Paths, Value Path lists and text explicitly with `as`:

```talk
put /reviews/2/by into p
say p as list
--> ["reviews", 2, "by"]
say ["reviews", 2, "by"] as path
--> /reviews/2/by
say items 1..-2 of p
--> /reviews/2
```

Error `path` fields (such as those from `explain` or `check`) are Path values too, so they print directly as `/items/1/qty` and work with `x at err's path`.

## `at` inside call arguments (pitfall)

Directly inside a Command Call's or Operation call's arguments (including `say`, `ask`, `tell` and labelled commands), `at` **always** parses as an Argument Label (`dock ship at bay`, `ask store to read doc at /users/1`), never as Path Access. Wrap Path Access in parentheses there: `say (product at /reviews/2/by)` or `dock (ship at spot)`. Everywhere else (`put`, `if`, `return`, function calls `f(…)`, inside brackets), `at` is Path Access with no extra parentheses needed.

## Working with JSON and `map` path functions

`decodeJson` from `json` parses JSON into exact decimals, maps, lists and `nothing` (for `null`), and `pointerPath` converts a 0-based RFC 6901 JSON Pointer string into a 1-based NorthTalk Path. The `map` Library's `lookup`, `withPath`, `withoutPath` and `hasPath` accept either a Path or a Value Path list:

```talk
use decodeJson, pointerPath from json
use hasPath, withPath from map

on start args
  put decodeJson(`{"items":[{"name":"lamp","qty":2}]}`) into doc
  put pointerPath("/items/0/name") into p
  say p
  --> /items/1/name
  say (doc at p)
  --> lamp
  put withPath(doc, /items/1/seen, true) into marked
  say hasPath(marked, /items/1/seen)
  --> true
end start
```

## Further reading

- [Paths](../../spec/04-expressions-and-statements.md#paths), [Optional key reads](../../spec/04-expressions-and-statements.md#optional-key-reads), [Nothing defaults](../../spec/04-expressions-and-statements.md#nothing-defaults) and [Writing through a Path](../../spec/04-expressions-and-statements.md#writing-through-a-path) in the Specification.
- [ADR 0184](../adr/0184-paths-are-a-value-kind-written-as-path-literals.md), [ADR 0189](../adr/0189-map-literals-take-shorthand-and-spread-entries-and-their-keys-stay-static.md), [ADR 0190](../adr/0190-from-is-a-reserved-argument-label-and-at-always-yields-to-labels-in-call-arguments.md) and [ADR 0198](../adr/0198-maps-support-is-in-and-repeat-for-each-and-repeat-accepts-counting.md).
- [`map` Library](../stdlib/libraries/map.md) and [`json` Library](../stdlib/libraries/json.md) reference pages.
