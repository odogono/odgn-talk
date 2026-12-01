# An Operation named for what it gives is asked `for`

`ask clock to now` reads badly. The [Operation naming guide](../../spec/09-embedding.md#operation-naming-guide) says to name an immediate Operation for its result, so Operations such as `clock.now`, `calendar.today` and `store.keys` are nouns, and a noun doesn't read after `to`. An Operation Declaration may now declare `ask: "for"`, and then the call is spelled `ask clock for now`. The word after an `ask`'s receiver is the **Ask Word**: `to` by default, `for` when declared. Each immediate or suspending Operation has exactly one valid Ask Word, and the loader checks it both ways, as it checks `and wait` against the mode ([ADR 0019](0019-one-predictive-grammar-with-contextual-keywords.md)). The declaration is load-time metadata, as Argument Labels are ([ADR 0115](0115-operation-declarations-may-declare-argument-labels.md)), but unlike a label the word can't be left out. This narrows [ADR 0012](0012-capabilities-are-called-through-tell-and-ask.md), whose uniform form was `ask … to`, and ADR 0019, which spelled a suspending call `ask X to op args and wait`.

- **Grammar:** `Ask ::= 'ask' Expression ('to' | 'for') Word …`. `for` is already a Reserved Word, and no operator reads it, so it ends the receiver and is decided on one token, as `to` is. The word after either is always an Operation name. `tell` stays `to` only, since a fire-and-forget call gives nothing to ask for. A `tell` block line and a Host Command write no Ask Word, and a Join's members are spelled as they are outside one.
- **Declaration:** `ask` is optional. Its only value is `"for"`, and leaving it out means `to`. It is allowed on immediate and suspending Operations. `DefineCapability` refuses any other value, and refuses the field on a fire-and-forget Operation, as `invalid value`. It changes only whether a call loads, as `labels` does, and it is carried wherever `labels` is: the Host Manifest, the Group Fingerprint, saves, restore's declaration matching, the message layer's `define-capability`, `stdlib.toml` and a corpus case's setup.
- **Load check:** an `ask` of an immediate or suspending Operation whose Ask Word isn't the one the Operation declares is the new load error `wrong ask word`, reported at the `to` or `for`. It is its own rule, reported alongside `wrong mode`, `wrong argument count` and `wrong labels`, and skipped when the Operation is `unknown operation`. A fire-and-forget Operation has no Ask Word, so any `ask` of one, with `to` or `for`, is `wrong mode` and never `wrong ask word`.
- **Libraries:** a Library's compilation declarations, and the message layer's `compile-library` `declarations`, carry `ask` as they carry `labels`. Library compilation checks each call's Ask Word, and loading a Script rechecks its imported Libraries' calls against the Script's own Grants, reporting `wrong ask word` at the `use` line and naming the original call site, as for the other call diagnostics. Lowering, disassembly, the Trace and the Cost Model don't change, since none of them writes the word.
- **Standard Capabilities:** these switch to `for`:
  - `clock.now`
  - `calendar.today`, `now`, `offset` and `zone`
  - `locale.numberSymbols`, `monthNames`, `dayNames` and `tag`
  - `store.keys`
  - `peer.caller`

  `calendar.toCivil` and `toInstant` keep `to`, since `for toCivil` reads no better, and so do `locale.upper` and `lower`, which read as verbs.
- **Naming guide:** an Operation is either a verb that reads after `to` (`fetch`, `charge`) or a noun for what it gives, declared `for` (`now`, `keys`).

## Considered Options

- **`for` as a free synonym of `to`:** the cheapest, but every call would have two spellings, `ask db for commit` would load, and the formatter couldn't pick one without the declarations. Checking the spelling against the declaration, as `and wait` is checked, avoids all three.
- **Verb names for the noun Operations** (`ask clock to read`): no grammar change, but no verb reads as well as `for now`, and the naming guide's advice to name an immediate Operation for its result would fight the grammar.
- **A boolean or a general `word` field:** `ask: "for"` reads as the call does, and leaves room for no other word.
- **A grace period in which `to` still loads with a warning:** two spellings would linger. Before language 1.0 a clean break with a quick fix is cheaper.

## Consequences

- Breaking in a language prerelease revision: every `ask` of a switched Operation fails to load until it is rewritten. The LSP offers a quick fix that swaps the word, and the repo's corpus, docs, examples and Folio Projects are rewritten with the change.
- The LSP offers `to` or `for` after an `ask`'s receiver, completes the Grant's immediate and suspending Operations after either, as `ask` completion already filters by mode, and rewrites the Ask Word to match the Operation accepted. Hover shows the spelled call.
- Folio's `transport.tempo`, `harness.page` and `harness.property` switch to `for`. `harness.frame` and `key`, used as commands, keep `to`.
- Every Core, every Host's Operation Declaration type and the message layer's catalogue carry the field.
