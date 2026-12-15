# Changelog

Notable changes to `@northtalk/editor` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), with an Unreleased
section for work awaiting a release.

## [Unreleased]

## [0.4.0] - 2026-12-15

### Breaking

- **spec:** Unify Text Pattern splicing on `${expr}` and make non-empty `(…)` the sole grouping syntax inside `<…>`, removing nested `<…>` grouping and the `< <` leading-group rule (ADR 0187, #2442).
- **spec:** A `-` after a chunk word, `element` or `elements` starts a negative index only when written as a minus sign, with a space before and none after, so `line - 1` and `element - 1` subtract from a variable while `line -1 of report` is still a chunk (#2443).
- **spec:** Make unary minus bind looser than exponentiation so `-2 ^ 2` evaluates to `-4` while negative exponents such as `2 ^ -3` remain valid (#2447).
- **spec:** Reserve `from` as an Argument Label across Handlers, Operations and `wait` events, move `wait`/`when` event senders to prefix `wait from <sender> for <event>` and `when from <sender>: <event>`, and make `at` always yield to Argument Labels directly in Command Call and Operation call arguments (ADR 0190).
- **spec:** Activate language 1.0-rc.6 for the syntax changes since rc.5, keeping provisional Cost Model 0 (#2548). Code identities and Group Fingerprints change, so recompile Libraries and regenerate pinned identities; Text Pattern groups, chunk-index minus spacing, unary minus with `^`, `from` and `at` in call arguments, `counting` chunk indices and trailing `use … as` aliases must be rewritten as chapter 0 describes, and a 1.0-rc.5 save is a mismatch.
- Implement ADR 0188 in the TS and Zig Cores and the Go embedded reactor: a `-` after a chunk word, `element` or `elements` starts an index only with a space before and none after, so `line - 1` subtracts (#2443).
- **spec:** Specify map membership with `is in`, map iteration with `repeat for each` yielding `{key, value}` entries, and `repeat … counting i` pass counters (ADR 0198). Adding `counting` to the FOLLOW set means unparenthesized chunk indices named `counting` (`item counting of xs`) now require parentheses (`item (counting) of xs`).
- **spec:** Allow per-name `as` aliases in `use` lists (`use pad, trim as tidy from text`) and remove the trailing `use x from lib as y` spelling (ADR 0201).
- **tools:** Remove the `beginner` and `standard` Lint Profiles, the Advanced Construct tags and the `advanced-construct` and `prefer-explicit-end` Lints: each Lint now has one level for everyone, so the suggestion hints such as `suggest-range-loop` show by default, and `northtalk lint --profile` and the `northtalk.profile` setting are gone (ADR 0202, #2519).

### Added

- **editor:** Highlight a Reserved Word written as a map key, such as `offer:` or `end:`, as a key rather than a keyword (ADR 0189).

## [0.3.0] - 2026-12-01

### Breaking

- **spec:** Activate language 1.0-rc.5 for the Ask Word, keeping provisional Cost Model 0 (#2384). Code identities and Group Fingerprints change, so recompile Libraries and regenerate pinned identities; `ask clock to now` and the other Operations named for what they give are now spelled `ask clock for now`, and a 1.0-rc.4 save is a mismatch.
- **tools:** The LSP offers `to` or `for` after an `ask`'s receiver, rewrites the Ask Word to the one the accepted Operation declares, spells hovers with it and offers a quick fix for `wrong ask word`, and Folio's `transport.tempo`, `harness.page` and `harness.property` are now asked `for`, so a Folio Project that asks them `to` must be rewritten (#2390).
- **spec:** An Operation named for what it gives is asked with `for`, as in `ask clock for now`: an Operation Declaration may declare `ask: "for"`, the Standard Capabilities' noun Operations (`clock.now`, `calendar.today`, `store.keys` and others) now do, and writing the other word is the load error `wrong ask word` (ADR 0185).
- **zig:** The Zig Core parses `ask g for op`, reports `wrong ask word` when a call writes the other word than its Operation declares, and carries an Operation's `ask: "for"` through `talk_operation`, `talk_operation_check`, `define-capability`, `compile-library`, the Group Fingerprint, the Host Manifest and save format 3, which still reads versions 1 and 2 (ADR 0185).

## [0.2.0] - 2026-11-30

### Breaking

- **spec:** Activate language 1.0-rc.4 for Paths, keeping provisional Cost Model 0 (#2364). Code identities and Group Fingerprints change, so recompile Libraries and regenerate pinned identities; an error's `path` field is now a Path, and a 1.0-rc.3 save is a mismatch.
- **spec:** Specify Paths: a `path` value kind written as Path Literals such as `/reviews/2/reviewerName`, read and written with `x at p`, and matched with Path Patterns such as `when /customer/tier is "gold"` (#2365). Error `path` fields and `pointerPath` now give a Path, so code that reads either as a list writes `err's path as list` or `pointerPath(t) as list`.
- **zig:** Give every Zig load diagnostic and syntax error an end position, the exclusive end of the token it is reported at, in `talk_diagnostic`'s `end_line`/`end_col`, the `load error` and `analyze-*` replies' `endLine`/`endCol`, and the Trace's `diag … end=`. `talk_diagnostic` grows, so a C Host built against an earlier `talk.h` must be rebuilt.

### Added

- **editor:** `@northtalk/editor` highlights Path Literals, with their holes as code, and `at` as a keyword; `/` after an operand still divides.

## [0.1.0] - 2026-11-17

### Added

- **editor:** The first release: `northtalk()` highlights NorthTalk with the Host's own `@northtalk/ts` and themes it through `--northtalk-*` CSS variables, and `diagnosticsSpec` shows a Host's check results as underlines, dropping results checked against older text.
