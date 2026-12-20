# The NorthTalk Spec

<!-- generated: version -->

This is language **1.0-rc.6**, with Cost Model **0**.

<!-- end -->

The Spec states every rule of the language once, in its final form. [Chapter 0](00-introduction.md) says how to read it. The [ADRs](../docs/adr/) hold the reasons, and the [tour](../docs/tour.md) is an informative introduction.

## Chapters

0. [Introduction and conventions](00-introduction.md)
1. [Lexical structure](01-lexical-structure.md)
2. [Grammar](02-grammar.md)
3. [Values](03-values.md)
4. [Expressions and statements](04-expressions-and-statements.md)
5. [Handlers, messages and scheduling](05-handlers-messages-and-scheduling.md)
6. [Errors and limits](06-errors-and-limits.md)
7. [Libraries and the Standard Library](07-libraries-and-the-standard-library.md), with the stdlib Libraries' source in [`stdlib/`](stdlib/)
8. [The Abstract Machine and the Cost Model](08-the-abstract-machine-and-the-cost-model.md)
9. [Embedding](09-embedding.md), with the interface declarations [`talk.go`](embedding/talk.go) and [`talk.ts`](embedding/talk.ts)
10. [Save and restore](10-save-and-restore.md)
11. [The Trace and conformance](11-the-trace-and-conformance.md), with the display form
12. [Sessions and tooling](12-sessions-and-tooling.md), including [Session observation and declaration documentation](session-observation.md)

## Appendices

- [A. Glossary](appendix-a-glossary.md)
- [B. Implementation order](appendix-b-implementation-order.md)
- [C. Handed off open](appendix-c-handed-off-open.md)

## Recovery Offers

Recovery Offers and two-phase catch search are specified in [chapter 4](04-expressions-and-statements.md#recovery-offers), with the machine and costs in [chapter 8](08-the-abstract-machine-and-the-cost-model.md#the-unwind-table), saved dispatch state in [chapter 10](10-save-and-restore.md#saving) and choice/entry records in [chapter 11](11-the-trace-and-conformance.md#recovery-choice-and-entry). [ADR 0060](../docs/adr/0060-errors-may-transfer-to-named-recovery-offers-chosen-before-unwinding.md) records the decision.

## Store Notifications

Store `watch` and `unwatch` are specified in [chapter 7](07-libraries-and-the-standard-library.md#store-watch-operations), with the Grant release hook and router in [chapter 9](09-embedding.md#the-grant-release-hook), checkpoints in [chapter 10](10-save-and-restore.md#store-notification-checkpoints), conformance scenarios in [chapter 11](11-the-trace-and-conformance.md#store-notification-conformance-scenarios) and Session driving in [chapter 12](12-sessions-and-tooling.md#session-store-notifications). [ADR 0061](../docs/adr/0061-host-notifications-share-routing-and-are-scoped-by-grant-bindings.md) records the design. Both Cores and Session Hosts implement the contract, and its Operation and Error Data Files are active.

## Causal Work cancellation

[Causal Work cancellation](embedding/causal-work-cancellation.md) lets the Host end work by Root Delivery or Broadcast between Pumps. [ADR 0210](../docs/adr/0210-cancelling-causal-work-between-pumps.md) gives the rationale. The [handoff](../docs/handoffs/2596-causal-work-cancellation.md) tracks conformance review and supporting releases.

## Batch Reload

[Batch Reload](embedding/batch-reload.md) lets a Host coordinate changes to several Scripts with its own transaction between Pumps. [ADR 0213](../docs/adr/0213-batch-reload-preserves-every-live-run.md) explains why the original Group keeps every Live Run. The [handoff](../docs/handoffs/2617-batch-reload.md) links the binding implementations and shared conformance cases.

## Broadcast drain Reports

[Broadcast drain Reports](embedding/broadcast-drain.md) identify every recipient Delivery when a Broadcast drains. [ADR 0212](../docs/adr/0212-hosts-learn-all-broadcast-recipients-when-the-input-drains.md) explains the timing. The [handoff](../docs/handoffs/2607-broadcast-drain.md) tracks implementation and release.

## Live Runs

[Live Runs](embedding/live-runs.md) specifies how a Host reads the current Runs of a Script Group and their Targets between Pumps without changing the Trace. [ADR 0211](../docs/adr/0211-hosts-can-read-live-runs-without-adding-a-host-input.md) explains the observation boundary. The [handoff](../docs/handoffs/2597-live-runs.md) covers implementation and verification.

## Target Holds

[Target Holds](embedding/target-holds.md) specifies how the Host blocks, releases and cancels work by Target within a Script Group. [ADR 0206](../docs/adr/0206-cancelling-work-by-target-skips-script-cleanup.md) records the rationale. The [handoff](../docs/handoffs/2563-target-holds.md) tracks release and review status.

## Target Retirement

[Target Retirement](embedding/target-retirement.md) specifies how the Host cancels a Target's work and disposes it permanently, refusing later sends while surviving Runs read it as Nothing. [ADR 0207](../docs/adr/0207-a-retired-target-refuses-sends-and-reads-as-nothing.md) records the rationale. The [handoff](../docs/handoffs/2573-target-retirement.md) tracks release status.

## Metered Operations

[The metering contract](embedding/metered-operations.md) specifies synchronous chunks and queued asynchronous Fuel authorization, with SQLite step charging. [ADR 0082](../docs/adr/0082-metered-operations-authorize-work-through-the-pump.md) records the choices; the [specification handoff](../docs/handoffs/472-metered-operations.md) names staged executable catalogues and implementation acceptance.

## Object element references

The [object element contract](embedding/object-elements.md) specifies
computed-name and positional Host Object references and counting. [ADR 0100](../docs/adr/0100-object-element-references-use-a-fixed-spelling-and-a-host-collection.md)
records the design. The [handoff](../docs/handoffs/1143-object-elements.md)
tracks each Core's support.

## Data Files

Before editing grammar, instructions or catalogues, use the [change-impact guide](../docs/agents/spec-changes.md) to identify generators, Core/tooling coverage requirements and delivery boundaries.

| File | Holds | Shown in |
| --- | --- | --- |
| [`version.toml`](data/version.toml) | The language version | [0](00-introduction.md) |
| [`grammar.ebnf`](data/grammar.ebnf) | The grammar's productions | [1](01-lexical-structure.md), [2](02-grammar.md) |
| [`grammar.toml`](data/grammar.toml) | Reserved Words, contextual keywords, the FOLLOW set, precedence, modifiers, two-token decisions and syntax error codes | [2](02-grammar.md) |
| [`diagnostics.toml`](data/diagnostics.toml) | The load-time diagnostic codes | [2](02-grammar.md) |
| [`envelope.toml`](data/envelope.toml) | Fields envelope messages, Report tags, ordered fields, item kinds and negotiated features | [Binary Request and Pump](embedding/request-pump-binary.md) |
| [`unicode.toml`](data/unicode.toml) | The Unicode version and the hash of each UCD file used | [1](01-lexical-structure.md) |
| [`units.toml`](data/units.toml) | The Unit Catalogue | [3](03-values.md) |
| [`errors.toml`](data/errors.toml) | The error-code catalogue, with template messages | [6](06-errors-and-limits.md) |
| [`limits.toml`](data/limits.toml) | The limits, the default limit profile and the conformance minimums | [6](06-errors-and-limits.md) |
| [`machine.toml`](data/machine.toml) | The Abstract Machine's instruction set | [8](08-the-abstract-machine-and-the-cost-model.md) |
| [`costs.toml`](data/costs.toml) | The Cost Model | [8](08-the-abstract-machine-and-the-cost-model.md) |
| [`host-errors.toml`](data/host-errors.toml) | The Host error catalogue | [9](09-embedding.md) |
| [`save-format.toml`](data/save-format.toml) | The save format: its header, sections, records and unions | [10](10-save-and-restore.md) |
| [`stdlib.toml`](data/stdlib.toml) | The Built-ins, the stdlib Libraries' exports, the text encodings `bytes` decodes, and the Standard Capabilities' Operations | [7](07-libraries-and-the-standard-library.md) |
| [`corpus.toml`](data/corpus.toml) | The Trace's records and their keys, and the keys of `case.toml` | [11](11-the-trace-and-conformance.md) |
| [`trace.ebnf`](data/trace.ebnf) | The grammars of the display form, the Trace's lines, Value Encoding case files and Session Transcripts | [11](11-the-trace-and-conformance.md), [12](12-sessions-and-tooling.md) |
| [`session.toml`](data/session.toml) | The Session Commands | [12](12-sessions-and-tooling.md) |

Each has a schema in [`data/schema/`](data/schema/), except `grammar.ebnf`, which the generator checks against `grammar.toml`, and `trace.ebnf`, whose productions it checks are each defined once and used. Run `bun install`, then `bun run spec:gen` after editing a Data File or `GLOSSARY.md`, `bun run grammar:check` after changing the grammar, and `bun run machine:check` after changing the lowering or `machine.toml`.
