# Spacing decides whether `-` after a chunk word starts an index

`line`, `word`, `item`, `byte`, `character`, `element` and the other chunk words are contextual, so authors may use them as variable names (`put 5 into line`). [ADR 0019](0019-one-predictive-grammar-with-contextual-keywords.md) made any `-` after one of them start a negative index, so `put line - 1 into prev` read `line -1 of …` and failed at `into` unless written `(line) - 1` ([#2443](https://github.com/odogono/odgn-talk/issues/2443)). Now a `-` after a chunk word, `element` or `elements` starts an index only when it has a space before it and none after it, the way a minus sign is written: `line -1 of report`, `character -n of w` and `element -(k) of p` are still Chunk Expressions and Object Element References, while `line - 1`, `line-1` and `element - 1` are subtraction. NorthTalk already decides by adjacency elsewhere: `name(` is a call and `name (` is grouping, and `m/s` is a Unit while `m / s` is division.

- **The rule:** whether a space follows `-` is a lexical fact about the `-` token. A space, tab, line break or the end of the source after it counts as a space, as does a line start or any space before it. The parser still decides with two tokens of lookahead, the chunk word and the `-`, so ADR 0019's limit holds.
- **What follows:** spacing alone decides. After an attached `-` the index is parsed as before, so a Name, `(` or any other operand may follow (`line -n of r`, `line -(i) of r`).
- **Remaining traps:** `put line -1 into x`, with a variable `line`, is still a Chunk Expression that fails at `into`. `put line - 1 of report into x` is now a subtraction that fails at `of`. Neither gets its own diagnostic. The canonical formatter already writes a minus sign attached and binary `-` spaced, so neither form comes out of it.
- **Release:** this is a breaking pre-1.0 change, shipped in the next release candidate with no version activation of its own.

## Considered Options

- **Keep ADR 0019's rule and parentheses:** simple, but a variable named `line` or `item` is common, and the failure appears far from the cause.
- **Attached after only (the issue's first proposal):** `-` with no space after starts an index, whatever comes before. That makes `line-1` a chunk, while `x-1` is subtraction everywhere else.
- **Fall back to subtraction when no `of` follows:** would also rescue `line -1 into x`, but needs unbounded lookahead past the index.
- **Reserve the chunk words:** breaks every Script using `line` or `item` as a name and conflicts with the Beginner Surface.

## Consequences

- Overrides the chunk-word bullet of ADR 0019. `put element - 1 into n`, which the Object Element Reference contract recorded as needing `(element) - 1`, is subtraction again.
- Each Core's lexer records the space after a `-` token, and its `chunk-word` decision reads it. The spec PR changes chapters 1 and 2, `grammar.toml`, the reference parser, `broken.talk`, and stages the new parses in `staged.talk`; it drops the `subtract-name` load diagnostic. The Cores, the staged cases' move into `broken.talk` and a Disassembly Case pinning each spacing follow in the implementation PR.
