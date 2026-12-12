# `use` aliases attach to each imported name

Previously, `use … as` sat after the Library name and renamed only a single imported name (`use trim from text as tidy`; [ADR 0020](0020-scripts-share-code-through-stateless-libraries.md)). Whenever a Host shipped domain Libraries sharing common export names such as `parse`, `format`, `validate` or `summary`, any clash forced Scripts to split every renamed export onto its own `use` line ([#2492](https://github.com/odogono/odgn-talk/issues/2492)). Each item in a `use` list now takes its own optional `as` alias (`use pad, trim as tidy, split from text`), and the trailing `use x from lib as y` form is removed before 1.0 so there is one canonical spelling.

This narrows [ADR 0019](0019-one-predictive-grammar-with-contextual-keywords.md) and [ADR 0020](0020-scripts-share-code-through-stateless-libraries.md).

## Syntax and load rules

- **Grammar:** `Use ::= 'use' UseItem ( ',' UseItem )* 'from' Name NL` with `UseItem ::= Name ( 'as' Name )?`. Parsing remains predictive LL(1): after an imported `Name`, `as`, `,` or `from` decides. No new Reserved Words, two-token decisions, Advanced tags or syntax error codes are added. `as` stays a contextual keyword in `grammar.toml`, now positioned after an imported name in `use`, before its local name.
- **Single-line only:** `Use` stays strictly single-line with no trailing comma before `from`, matching NorthTalk's other declaration heads. Long import lists split across multiple `use` lines from the same Library.
- **Removed trailing `as`:** `use trim from text as tidy` and `use pad, trim from text as tidy` fail with the ordinary `unexpected token` at `as`.
- **Bindings and diagnostics:** each `UseItem` resolves its first `Name` against the Library's exports and binds the local name (`alias ?? name`). `functionName(f)` keeps the Library's export name. `unknown import` reports at the Library `Name` when the Library is missing, or at the exported `Name` (never the alias) when the export is missing. `missing grant`, `import cycle` and `wrong ask word` remain at the `use` line.
- **Clashes and edge cases:** `name clash` checks only uniqueness of the resulting local names across all Imports and local declarations, reported at the later local name (for an Import, its local name in the `use` line — the name after `as` when renamed). Self-aliases (`use trim as trim from text`) and importing one export under multiple distinct local names (`use format as formatA, format as formatB from orders`) remain valid at load time, matching what separate `use` lines already allow. Import `name clash` messages hint renaming with per-item `as` (message wording stays outside Core parity).
- **Sessions:** when a later `use` supersedes a subset of names from an earlier multi-name `use`, both Session Hosts (TS and Zig) preserve per-item aliases in the rewritten `use` line and check unaliased imports per item.

## Tooling

- **Surface and formatting:** per-item `as` belongs to the Beginner Surface ([ADR 0027](0027-layers-are-a-tooling-view-over-one-language.md)). The formatter prints each `use` line and item order as written, without merging or sorting lines. The Lint engine stays silent on redundant self-aliases (`name as name`) for now.
- **LSP navigation and completion:** each remote export `Name` inside a `UseItem` resolves through its own item's binding for definition, hover, references and rename (rather than picking the first binding on the `Use` node). Completion suppresses Library export suggestions after `as ` while the author types a new local name, and resumes export suggestions after `, `.
- **LSP `name clash` quick fix:** whenever a `name clash` diagnostic sits on a `UseItem`'s local name, the LSP offers `Rename import with 'as'` — inserting ` as <suggested>` on an unaliased item (`use format, total from billing` → `use format as formatBilling, total from billing`) or replacing the alias on an already-aliased item. `<suggested>` is `<exportName><PascalCaseLibrary>`, appending `2`, `3`, … if that name is already bound in scope.

## Considered Options

- **Keeping trailing `use x from lib as y` alongside per-item `as`:** avoids migrating existing pre-1.0 code and corpus cases, but carries two spellings for one construct into 1.0 and complicates formatting, Session rewriting and tooling.
- **Adding a dedicated syntax error code for trailing `as`:** would flag old habits specifically, but trailing `as` is an internal prerelease removal rather than an external language trap like HyperTalk's `repeat with`; plain `unexpected token` at `as` keeps `grammar.toml` lean, matching [ADR 0187](0187-text-patterns-splice-with-dollar-brace-and-group-with-parentheses.md).
- **Forbidding self-aliases or duplicate exports under distinct aliases at load time:** adds special-case load errors that diverge from separate `use` lines without preventing a real bug; a lint hint can cover redundant `name as name` later if warranted.
- **Allowing multiline `use` lists or trailing commas:** breaks NorthTalk's rule that line breaks are ignored only inside delimiters (`(…)`, `[…]`, `{…}`), and multiple `use` lines from the same Library already handle long import lists.
- **Qualified or namespaced Library references (`orders.format`, `format of orders`):** deferred out of scope as a separate design question; [ADR 0020](0020-scripts-share-code-through-stateless-libraries.md) records the lexical and grammar trade-offs.

## Consequences

- Breaking change to pre-1.0 `use … from … as` source syntax (48 existing occurrences across 28 files, including 10 Corpus files whose traces/hashes update). The language prerelease version stays on `1.0-rc.5` to batch with other pre-1.0 language changes; Cost Model `0` is unchanged, with no new instructions, opcodes or Advanced tags.
- `GLOSSARY.md` needs no change: **Import** already describes `use … from …` without pinning `as` placement.
- Planned as a single PR covering the Spec (`spec/02-grammar.md`, `spec/07-libraries-and-the-standard-library.md`), Data Files (`grammar.ebnf`, `grammar.toml`, `diagnostics.toml`), regenerated tables, reference parser and lowering, TS and Zig Cores (including Session Hosts), Conformance Corpus migrations and new cases (with human first blessing as usual), Tooling (LSP, VS Code TextMate grammar) and Docs.
