# Changelog

Notable changes to `@northtalk/editor` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), with an Unreleased
section for work awaiting a release.

## [Unreleased]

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
