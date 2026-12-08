# Paths are a value kind written as Path Literals

Reaching into decoded JSON took either a chain of `the k of item n of …`, which raises on the first missing step, or `lookup(m, ["reviews", 2, "reviewerName"])`, which needs `use map` and a list. We add a **Path** value kind, written as a **Path Literal** such as `/reviews/2/reviewerName`; an **`at`** operator that reads, writes and deletes through one; and a **Path Pattern**, `when /customer/tier is "gold"`. Paths are a kind rather than lists so they show as themselves, carry their segment types, and can be tested with `is a path`.

## The kind

- **Literal:** a Word (Reserved Words included) or quoted text is a key; an integer is a 1-based position, negative from the end; `/` alone is the empty Path. It lexes as one token where an operand starts, so `x / y` stays division. A literal `/0` is a load error. Path Literals are allowed in Constants and Guards.
- **Holes:** `${e}` uses the Interpolated Text hole syntax and supplies exactly one segment: text is a key, an integer a position, anything else (a Path or list included) raises `wrong kind`. The value is never re-parsed, so `"a/b"` stays one key. `${...e}` splices every segment of a Path or list, and is the only way to join Paths. Holes can't be mixed with literal characters in a segment.
- **Conversions:** `p as list` gives the Value Path; `xs as path` checks each element and raises `can't convert` with `to` `"path"`. `p as text` and `say p` give the Path Literal form, quoting keys that aren't plain Words or would read as numbers; `t as path` parses that form. `json`'s `pointerPath` stays the reader for 0-based RFC 6901 text, and now gives a Path. `encodeJson` writes a Path as its text form; `decodeJson` never makes one.
- **Equality:** Paths are equal when their segments are; a Path never equals a list. Paths aren't ordered.
- **Reading like a list:** `item n of p`, `the length of p`, ranges of items (giving a Path, so `items 1..-2 of p` is the parent) and `repeat for each` work read-only; writing a chunk of a Path is `not a container`. List patterns don't match a Path.
- **Name:** the kind is `path` everywhere: `is a path`, the Shape term, the Host tag and `kind` in errors. Bare "path" now means this kind; the message chain is always "Message Path".
- **At the Host:** a new tagged kind `path` in the Value Encoding, Save format and generated codecs.
- **Errors:** an error's `path` field becomes a Path, so it prints as `/reviews/2`, and a root error's is the empty Path `/`. Scripts that destructured it as a list write `err's path as list`. The exception is `can't patch`, whose `path` stays the JSON Pointer text of the failed operation, as RFC 6902 writes it. This amends [ADR 0033](0033-the-error-catalogue-settles-its-fields-and-codes.md), and `pointerPath`'s result amends [ADR 0136](0136-value-path-writes-are-pure-map-functions-that-never-create-parents.md).

## Using one

- **`at` and Argument Labels:** `at` was already an Argument Label (`dock ship at bay`, `ask world to dock ship at "red hangar"`). So directly in a Command Call's or Operation call's arguments, `at` is Path Access only before a Path Literal, and a computed Path there is written `dock (ship at p)` or `dock ship at /${...p}`. Everywhere else, brackets and a function call's `( … )` included, `x at p` takes any operand. The parser knows when it is in such arguments, so the grammar stays predictive.
- **`x at p` reads like `lookup`:** Nothing as soon as a step is missing or Nothing, `wrong kind` on a wrong-kind step, never a Host call, so it is allowed in Guards; `otherwise` gives a default. It binds looser than an `of` chain and associates left. `at`, `lookup`, `withPath`, `withoutPath` and `hasPath` each accept a Path or a list; that is two defined operand kinds, not coercion ([ADR 0003](0003-no-implicit-coercion.md)).
- **`x at p` is a Container** for `put … into/before/after`, `add`, `subtract`, `multiply`, `divide` and `delete`, writing as `withPath` and deleting as `withoutPath` ([ADR 0136](0136-value-path-writes-are-pure-map-functions-that-never-create-parents.md)): missing parents raise, only the last step adds. `set` stays Host-only. Deleting a literal `/` is a load error.
- **Path Patterns** are an ordinary pattern form wherever Destructuring is allowed, and nest inside other patterns, relative to that part of the value. After `is` comes any pattern, binding as usual; without `is`, the pattern tests that the path exists. A missing path or wrong-kind step fails the match without raising, as a map pattern's missing key does, so `is nothing` matches only a path that exists and holds Nothing. Holes are evaluated, as a pin is, and never bind. One path per pattern; more go in a map pattern or a Guard. To match a subject that is itself a given Path, use a pin or a Guard.

## Considered Options

- **Path Literals as plain lists:** first chosen in this ADR's grilling, then reversed. It was far cheaper, but paths printed as lists, couldn't be told from other lists, and lost whether `"2"` was a key.
- **RFC 6901 syntax or a `~p` sigil:** rejected. JSON Pointer counts from 0 and the language from 1, and the language has no sigils (it keeps Text Patterns rather than regexes, [ADR 0007](0007-text-patterns-are-linear-time.md)).
- **Holes as `( e )`, like Text Pattern splices:** rejected for `${e}`, so one interpolation syntax covers text and paths.
- **A join operator:** rejected; `/` after an operand is division, and `${...p}` already joins.
- **`at` only before a Path Literal, everywhere:** rejected; every computed Path would pay `/${...p}`, not only those in labelled calls.
- **`at` no longer a label:** rejected; it breaks the tour, the corpus and Host Operations that declare an `at` label.
- **A second keyword for computed Paths:** rejected; two spellings for one operation.
- **`when x at /a/b is 3`:** rejected for `when /a/b is 3`; the subject is already in scope.
- **`encodeJson` refusing Paths, like Quantities:** rejected; a Path has one obvious JSON form, its text.

## Consequences

- Breaking in a language prerelease revision, through error `path` fields and `pointerPath`'s result; the rest is additive. Cost Model 0 is unchanged in shape, each `at`, Path Pattern, `path-set` and `path-delete` step charged exactly as the matching step is today: a key step as `the k of`, and a position step as `item n of` on a list, with its scanning term. A write charges no read of its leaf, which it only writes, and comparing two Paths scans them as lists of their segments, so a long comparison isn't free.
- **An error's `path`** is a Path even when the steps taken hold one a Path can't, a `0` or a position past the position limit, as a Value Path may: it is the longest leading prefix of the steps taken that is a Path, an integral position such as `1.0` written `1`. The error keeps its code, so `withPath` still raises `wrong kind` there, not `can't convert` or `out of range`.
- Every Core, every Host's Value Encoding and codecs, the Save format, the Trace and the tooling change.
- Clause Shapes don't take Path Patterns yet.
- Amended by [ADR 0190](0190-from-is-a-reserved-argument-label-and-at-always-yields-to-labels-in-call-arguments.md): directly in Command Call and Operation call arguments, `at` always yields to Argument Labels rather than acting as Path Access before a Path Literal.
