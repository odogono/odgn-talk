# Text, Chunks and Patterns

> This is an informative guide to working with text in NorthTalk: NFC Characters, literal forms, Chunk Expressions, `whose` clauses, Text Patterns (`<…>`), `replace` and Match Search. The rules are in [the spec](../../spec/04-expressions-and-statements.md#chunk-expressions), and where the two disagree, the spec wins. Capitalised terms are defined in the [glossary](../../GLOSSARY.md). Each `talk` block with `-->` lines is run through `bun run northtalk` in CI; blocks without `-->` show Scripts that rely on Host-supplied Grants or peer Scripts.

Text in NorthTalk is a sequence of **Characters** — extended grapheme clusters in Unicode NFC, counting what a human reader sees rather than UTF-8 bytes or UTF-16 code units. Text compares exactly and case-sensitively unless you write `ignoring case`.

## Text literals

NorthTalk gives you three text literal forms so you never fight backslash escaping:

- **Double quotes (`"…"`)** stay on one line and have **no escapes** — `"C:\new"` is literally those six characters. Combine with `&` and Built-in Constants (`newline`, `tab`, `quote`) when needed.
- **Backticks (`` `…` ``)** interpolate `${expr}`, accept escapes such as `\n`, and strip the closing fence's indentation when started with a newline.
- **Raw fences (`"""…"""`)** preserve `${…}`, quotes and backslashes literally — ideal for templates you pass to `text.format`.

```talk
put 3 into count
say `Found ${count} items`
--> Found 3 items
put """
  Hello ${name},
  Welcome aboard.
  """ into template
say template
--> Hello ${name},
--> Welcome aboard.
```

## Chunk Expressions

A **Chunk Expression** addresses part of a text (or list) by kind and 1-based position: `character`, `word`, `item` (comma-separated by default, or `delimited by ";"`), `line` and `code point`.

Negative positions count from the end (`-1` is the last chunk), and ranges slice cleanly (`2..-1` is everything after the first):

```talk
put "The quick brown fox" into sentence
say word 2 of sentence
--> quick
say word -1 of sentence
--> fox
say characters 2..-1 of "hello"
--> ello
say item 2 of "a;b;c" delimited by ";"
--> b
say the words of sentence
--> ["The", "quick", "brown", "fox"]
```

Chunk Expressions rooted in a variable are also **Containers**, so `put`, `delete`, and `put … before/after` edit in place (producing a new value under Value Semantics):

```talk
put "a,b,c" into row
put "X" into item 2 of row
say row
--> a,X,c
delete item 1 of row
say row
--> X,c
```

Two subtle details to remember:

- **Range clipping:** reading past the end gives `""` (or `[]` for lists), and a range whose start is past its end gives empty text — no manual bounds guard needed. Writing past the end pads items and lines, and raises an error for characters and words.
- **Spacing after chunk words:** chunk words like `line`, `word` and `item` are contextual, so they can still be variable names. A `-` with a space before it and none after it starts a negative index (`word -1 of s`), while spaced `word - 1` or attached `word-1` is subtraction.

## Filtering with `whose`

A **Whose Clause** filters chunks (or elements of a list or Object Collection) with `every`, `the first`, `the last`, or an ordinal. Inside the condition, `it` is the chunk being tested, and a leading property/key name reads off `it` directly:

```talk
say every item of [3, 8, 1, 12] whose it > 5
--> [8, 12]
say the last word of "a bb ccc dd" whose length = 2
--> dd
say the first item of [1, 3] whose it > 5
--> nothing
```

`every` always returns a list (even when filtering text). Whose selections are read-only (never Containers), and their conditions may call Built-ins only, never Script or Library functions.

## Text Patterns (`<…>`)

A **Text Pattern** is NorthTalk's readable, linear-time alternative to regular expressions, written in `<…>`. Because matching is guaranteed linear-time (no backreferences, no lookaround, greedy by default with optional `lazily`), untrusted patterns can never trigger catastrophic backtracking.

Test with `matches` (whole text) or `contains` (anywhere in the text), or bind parts directly in `match` using Captures (`name: …`) and Typed Elements (`as number`):

```talk
on classify line
  match line
    when <"ID-", num: 4 digits as number, " ", label: word> then
      return "item #" & num & " (" & label & ")"
    when <qty: a number, " x ", sku: word> then
      return qty * 2 & " doubled of " & sku
    when contains <"WARN"> then
      return "warning"
    else
      return "other"
  end match
end classify

on start args
  say classify("ID-0042 bolt")
  --> item #42 (bolt)
  say classify("3 x nut")
  --> 6 doubled of nut
  say classify("disk WARN low")
  --> warning
end start
```

### Grouping with `(…)` and splicing with `${…}`

A Text Pattern is a first-class value: store reusable pieces in variables or Constants, group alternatives or sequences with `(…)`, and splice another pattern in with `${expr}` (the same interpolation syntax as backticks and Paths):

```talk
put <4 digits> into yearPat
put <${yearPat}, "-", 2 digits, "-", 2 digits> into isoDate
put <one or more of (letter or digit)> into ident

say "2026-12-15" matches isoDate
--> true
say "item42" matches ident
--> true
say "a cat sat" contains <word break, "cat", word break>
--> true
```

## Replacing and searching matches

`replace` works both as a statement (mutating a Container) and as an expression (returning new text without modifying the input). Its replacement expression runs once per match with the pattern's Captures in scope. Use `replace first` to replace only the first hit.

For extracting every hit with positions and Captures, use a **Match Search** (`every match of <pattern> in text`), which returns a list of `{text, range, captures, ranges}` maps:

```talk
put "Smith, Ann" into fullName
replace <last: word, ", ", first: word> in fullName with first & " " & last
say fullName
--> Ann Smith

say replace <"-"> in "a-b-c" with "+"
--> a+b+c

put every match of <digits> in "a1 b22 c333" into hits
say the length of hits
--> 3
say (the text of item 2 of hits) & " at " & (the range of item 2 of hits)
--> 22 at 5..6
```

`offset(<"warn" ignoring case>, text)` gives the 1-based Character position of the first match (or `0` when absent).

## When to use Chunks vs. Text Patterns

- **Use Chunk Expressions** for structured delimiters (`word 2`, `line 1`, `item 3 delimited by ";"`, `characters 2..-1`) and in-place edits (`put … into item 2 of row`).
- **Use Text Patterns** when you need validation, typed extraction (`as number`), alternation (`or`), anchors (`word break`, `start`, `end`), capture-based `replace`, or finding every match with ranges.

## Further reading

- [Chunk Expressions](../../spec/04-expressions-and-statements.md#chunk-expressions), [Whose Clauses](../../spec/04-expressions-and-statements.md#whose-clauses), [Text Patterns](../../spec/04-expressions-and-statements.md#text-patterns) and [`replace`](../../spec/04-expressions-and-statements.md#replace) in the Specification.
- [ADR 0007](../adr/0007-text-patterns-are-linear-time.md), [ADR 0011](../adr/0011-text-is-nfc-grapheme-clusters-compared-exactly.md), [ADR 0053](../adr/0053-backticks-interpolate-and-raw-fences-preserve-text.md), [ADR 0187](../adr/0187-text-patterns-splice-with-dollar-brace-and-group-with-parentheses.md) and [ADR 0188](../adr/0188-spacing-decides-whether-minus-after-a-chunk-word-starts-an-index.md).
- [`text` Library reference](../stdlib/libraries/text.md) and [Common idioms](../idioms.md#fill-a-template).
